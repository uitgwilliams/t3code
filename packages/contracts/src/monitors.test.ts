import { assert, describe, expect, it } from "@effect/vitest";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as Schema from "effect/Schema";

import {
  appendMonitorHistoryPoint,
  appendMonitorRecentPoint,
  type HostMonitorSample,
  MonitorAlertsState,
  type MonitorHistory,
  monitorHistoryPoint,
} from "./monitors.ts";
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

describe("monitor history helpers", () => {
  const sample = (sampledAtMs: number, disks: HostMonitorSample["disks"]): HostMonitorSample => ({
    version: 1,
    type: "sample",
    sampledAtMs,
    intervalMs: 2000,
    os: "linux",
    arch: "x64",
    cpuModel: "Test CPU",
    uptimeSec: 100,
    loadAvg: [0.1, 0.2, 0.3],
    cpu: {
      utilization: 0.5,
      packageTempC: 50,
      clockMhz: 2400,
      throttled: false,
      cores: [{ id: 0, utilization: 0.5, tempC: 50, clockMhz: 2400 }],
    },
    memory: {
      totalBytes: 16_000,
      usedBytes: 8_000,
      availableBytes: 8_000,
      cachedBytes: 2_000,
      freeBytes: 4_000,
      swapTotalBytes: 1_000,
      swapUsedBytes: 0,
    },
    pressure: {
      cpu: null,
      memory: null,
      io: null,
      darwinMemoryLevel: null,
    },
    disks,
    network: null,
    processes: null,
  });

  it("monitorHistoryPoint adds up the read and write rates of two disks, and gives null when one disk's rate is null", () => {
    const firstDisk: HostMonitorSample["disks"][number] = {
      mount: "/",
      device: "/dev/a",
      totalBytes: 100,
      usedBytes: 50,
      freeBytes: 50,
      readBytesPerSec: 10,
      writeBytesPerSec: 20,
    };
    const disks: HostMonitorSample["disks"] = [
      firstDisk,
      {
        mount: "/data",
        device: "/dev/b",
        totalBytes: 200,
        usedBytes: 100,
        freeBytes: 100,
        readBytesPerSec: 30,
        writeBytesPerSec: 40,
      },
    ];
    expect(monitorHistoryPoint(sample(1000, disks))).toMatchObject({
      diskReadBytesPerSec: 40,
      diskWriteBytesPerSec: 60,
    });
    expect(
      monitorHistoryPoint(sample(1000, [{ ...firstDisk, readBytesPerSec: null }])),
    ).toMatchObject({
      diskReadBytesPerSec: null,
      diskWriteBytesPerSec: 20,
    });
  });

  it("appendMonitorRecentPoint returns the same array for a repeated time, uses the 15 minute boundary, and caps at 450 entries", () => {
    const time = 1_000_000;
    const point = monitorHistoryPoint(sample(time, []));
    const recent = [monitorHistoryPoint(sample(time, []))];
    expect(appendMonitorRecentPoint(recent, point)).toBe(recent);

    const boundary = appendMonitorRecentPoint(
      [monitorHistoryPoint(sample(100_000, [])), monitorHistoryPoint(sample(100_001, []))],
      point,
    );
    expect(boundary.map(({ sampledAtMs }) => sampledAtMs)).toEqual([100001, 1000000]);

    const many = Array.from({ length: 500 }, (_, index) =>
      monitorHistoryPoint(sample(time - 500 + index, [])),
    );
    const capped = appendMonitorRecentPoint(many, point);
    expect(capped).toHaveLength(450);
    expect(capped.at(-1)).toEqual(point);
  });

  it("appendMonitorHistoryPoint keeps the newest point of a minute and drops minute entries 60 or more minutes old", () => {
    const first = appendMonitorHistoryPoint(
      {
        recent: [],
        minute: [
          monitorHistoryPoint(sample(0, [])),
          monitorHistoryPoint(sample(60_000, [])),
          monitorHistoryPoint(sample(3_540_000, [])),
        ],
      },
      monitorHistoryPoint(sample(3_540_001, [])),
    );
    expect(first.minute.map(({ sampledAtMs }) => sampledAtMs)).toEqual([0, 60000, 3540001]);

    const second = appendMonitorHistoryPoint(first, monitorHistoryPoint(sample(3_600_000, [])));
    expect(second.minute.map(({ sampledAtMs }) => sampledAtMs)).toEqual([60000, 3540001, 3600000]);
  });

  it("after a failure, the same time leaves history unchanged and gives a recent list with only that point", () => {
    const point = monitorHistoryPoint(sample(1_000_000, []));
    const history: MonitorHistory = { recent: [point], minute: [point] };
    const samePoint = monitorHistoryPoint(sample(1_000_000, []));
    expect(appendMonitorHistoryPoint(history, samePoint)).toBe(history);
    expect(appendMonitorRecentPoint([], samePoint)).toEqual([samePoint]);
  });
});
