import {
  appendMonitorHistory,
  DEFAULT_SERVER_SETTINGS,
  type HostMonitorSample,
  type MonitorAlertSettings,
  type MonitorHistory,
  type MonitorsCiState,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { parseCiSnapshot } from "./ciSnapshotParser.ts";
import {
  evaluateMonitorAlerts,
  monitorAlertsState,
  restoreMonitorAlerts,
  savedMonitorAlerts,
  type MonitorAlertEntries,
} from "./monitorAlertRules.ts";

const DEFAULTS = DEFAULT_SERVER_SETTINGS.monitorAlerts;
const T0 = 1_800_000_000_000;
const SECOND = 1000;
const MINUTE = 60 * SECOND;

interface Levels {
  readonly tempC?: number | null;
  readonly memory?: number | null;
  readonly cpu?: number | null;
  readonly freePercent?: number;
}

const sample = (atMs: number, levels: Levels = {}): HostMonitorSample => {
  const { tempC = 50, memory = 0, cpu = 0, freePercent = 50 } = levels;
  return {
    version: 1,
    type: "sample",
    sampledAtMs: atMs,
    intervalMs: 30_000,
    os: "linux",
    arch: "x64",
    cpuModel: null,
    uptimeSec: null,
    loadAvg: null,
    cpu: { utilization: null, packageTempC: tempC, clockMhz: null, throttled: null, cores: [] },
    memory: {
      totalBytes: 1000,
      usedBytes: 500,
      availableBytes: 500,
      cachedBytes: null,
      freeBytes: null,
      swapTotalBytes: null,
      swapUsedBytes: null,
    },
    pressure: {
      cpu: cpu === null ? null : { someAvg10: 0, someAvg60: cpu },
      memory: memory === null ? null : { someAvg10: memory, fullAvg10: 0 },
      io: null,
      darwinMemoryLevel: null,
    },
    disks: [
      {
        mount: "/data",
        device: null,
        totalBytes: 1000,
        usedBytes: 1000 - freePercent * 10,
        freeBytes: freePercent * 10,
        readBytesPerSec: null,
        writeBytesPerSec: null,
      },
    ],
    network: null,
    processes: null,
  };
};

/** A CI snapshot as the parser publishes it. */
const ciState = (
  atMs: number,
  { jobs = [], hosts = [] }: { jobs?: unknown[]; hosts?: unknown[] } = {},
): MonitorsCiState => {
  const parsed = parseCiSnapshot(
    new TextEncoder().encode(
      JSON.stringify({ version: 3, updated_at: atMs / 1000, jobs, pools: { bair: hosts } }),
    ),
  );
  if (parsed.kind !== "ok") throw new Error(parsed.kind);
  return {
    state: "ok",
    staleCause: null,
    receivedVersion: null,
    expectedVersion: null,
    snapshot: parsed.snapshot,
    lastGoodAtMs: atMs,
  };
};
const job = (sinceMs: number, status = "queued") => ({ id: 1, status, since: sinceMs / 1000 });

/** One server's checks: what it holds between them and what clients see. */
const monitor = (
  rules: MonitorAlertSettings = DEFAULTS,
  start: MonitorAlertEntries = new Map(),
) => {
  let entries = start;
  let previousAtMs: number | null = null;
  let history: MonitorHistory = { recent: [], minute: [] };
  let latest: HostMonitorSample | null = null;
  const check = (nowMs: number, ci: MonitorsCiState | null = null) => {
    entries = evaluateMonitorAlerts(
      { machine: { id: "local", latest, recent: history.recent }, ci },
      rules,
      entries,
      previousAtMs,
      nowMs,
    );
    previousAtMs = nowMs;
    return monitorAlertsState(entries);
  };
  const report = (atMs: number, levels?: Levels) => {
    latest = sample(atMs, levels);
    history = appendMonitorHistory(history, latest);
  };
  return {
    check,
    report,
    /** A fresh sample, checked as it arrives. */
    at: (atMs: number, levels?: Levels) => {
      report(atMs, levels);
      return check(atMs);
    },
    saved: () => savedMonitorAlerts(entries),
  };
};

const rulesOf = (state: ReturnType<typeof monitorAlertsState>) =>
  state.active.map(({ rule }) => rule);

describe("monitor alert rules", () => {
  const cpuOn = { ...DEFAULTS, cpuPressure: { enabled: true, percent: 40 } };

  it.each([
    ["diskSpace", { freePercent: 10.1 }, { freePercent: 10 }],
    ["memoryPressure", { memory: 19.9 }, { memory: 20 }],
    ["cpuPressure", { cpu: 39.9 }, { cpu: 40 }],
  ] as const)("alerts for %s at its limit and not just short of it", (rule, short, at) => {
    expect(rulesOf(monitor(cpuOn).at(T0, short))).toEqual([]);
    expect(rulesOf(monitor(cpuOn).at(T0, at))).toEqual([rule]);
  });

  it("leaves CPU pressure off by default", () => {
    expect(rulesOf(monitor().at(T0, { cpu: 99 }))).toEqual([]);
  });

  it("alerts for temperature after 2 minutes of sample time at 90 degrees", () => {
    const hot = monitor();
    for (let at = T0; at <= T0 + 90 * SECOND; at += 30 * SECOND) hot.at(at, { tempC: 90 });
    // Two minutes of arrival time pass, but the samples span only 90 seconds.
    expect(rulesOf(hot.check(T0 + 2 * MINUTE))).toEqual([]);
    expect(rulesOf(hot.at(T0 + 2 * MINUTE, { tempC: 90 }))).toEqual(["temperature"]);

    const warm = monitor();
    for (let at = T0; at <= T0 + 5 * MINUTE; at += 30 * SECOND) warm.at(at, { tempC: 89.9 });
    expect(rulesOf(warm.check(T0 + 5 * MINUTE))).toEqual([]);
  });

  it("does not add up temperature across a gap in samples", () => {
    const server = monitor();
    server.at(T0, { tempC: 95 });
    server.at(T0 + MINUTE, { tempC: 95 });
    expect(rulesOf(server.at(T0 + 3 * MINUTE, { tempC: 95 }))).toEqual([]);
  });

  it("alerts for a silent machine 5 minutes after its last sample", () => {
    const server = monitor();
    server.at(T0);
    for (let at = T0 + MINUTE; at < T0 + 5 * MINUTE; at += MINUTE) server.check(at);
    expect(rulesOf(server.check(T0 + 5 * MINUTE - 1))).toEqual([]);
    expect(server.check(T0 + 5 * MINUTE).active).toMatchObject([
      { rule: "machineUnreachable", value: 5 },
    ]);
  });

  it("never alerts for a machine that has not reported", () => {
    const server = monitor();
    for (let at = T0; at <= T0 + 60 * MINUTE; at += MINUTE) server.check(at);
    const state = server.check(T0 + 61 * MINUTE);
    expect(state.active).toEqual([]);
    expect(state.cantTell.map(({ rule }) => rule)).toContain("machineUnreachable");
  });

  it("does not call a machine unreachable after this host itself slept", () => {
    const server = monitor();
    server.at(T0);
    expect(rulesOf(server.check(T0 + 20 * MINUTE))).toEqual([]);
  });

  it("neither raises nor clears a problem on a missing reading", () => {
    const server = monitor();
    expect(server.at(T0, { memory: null })).toMatchObject({
      active: [],
      cantTell: [{ rule: "memoryPressure" }],
    });
    server.at(T0 + MINUTE, { memory: 30 });
    expect(server.at(T0 + 2 * MINUTE, { memory: null }).active).toMatchObject([
      { rule: "memoryPressure", value: 30, cantTell: true },
    ]);
  });

  it.each([
    ["just under 10 minutes", 10 * MINUTE - SECOND, T0],
    ["10 minutes", 10 * MINUTE, T0 + 11 * MINUTE],
  ])("announces again only after being clear for %s", (_, clearFor, announcedAtMs) => {
    const server = monitor();
    server.at(T0, { memory: 30 });
    for (let minute = 1; minute <= 10; minute++) server.at(T0 + minute * MINUTE);
    server.at(T0 + MINUTE + clearFor);
    expect(server.at(T0 + 11 * MINUTE, { memory: 30 }).active).toMatchObject([{ announcedAtMs }]);
  });

  it("starts the 10 clear minutes again after a gap", () => {
    const server = monitor();
    server.at(T0, { memory: 30 });
    for (let minute = 1; minute <= 6; minute++) server.at(T0 + minute * MINUTE);
    server.at(T0 + 7 * MINUTE, { memory: null });
    for (let minute = 8; minute <= 13; minute++) server.at(T0 + minute * MINUTE);
    expect(server.at(T0 + 14 * MINUTE, { memory: 30 }).active).toMatchObject([
      { announcedAtMs: T0 },
    ]);
  });

  it("does not announce a known problem again after a restart", () => {
    const before = monitor();
    before.at(T0, { memory: 30 });
    const after = monitor(DEFAULTS, restoreMonitorAlerts(before.saved()));
    expect(after.check(T0 + MINUTE).active).toMatchObject([{ announcedAtMs: T0, cantTell: true }]);
    expect(after.at(T0 + 2 * MINUTE, { memory: 30 }).active).toMatchObject([
      { announcedAtMs: T0, cantTell: false },
    ]);
  });

  it("forgets the problems of a rule that is turned off", () => {
    const before = monitor();
    before.at(T0, { memory: 30 });
    const off = { ...DEFAULTS, memoryPressure: { enabled: false, percent: 20 } };
    const after = monitor(off, restoreMonitorAlerts(before.saved()));
    expect(after.at(T0 + MINUTE, { memory: 30 }).active).toEqual([]);
    expect(after.saved()).toEqual([]);
  });

  it("alerts for a job waiting 15 minutes, by the snapshot's own time", () => {
    const check = (waitedMs: number, status?: string) =>
      rulesOf(monitor().check(T0, ciState(T0, { jobs: [job(T0 - waitedMs, status)] })));
    expect(check(15 * MINUTE - SECOND)).toEqual([]);
    expect(check(15 * MINUTE)).toEqual(["jobWaiting"]);
    expect(check(60 * MINUTE, "in_progress")).toEqual([]);
  });

  it("alerts at once for a failed CI controller and names it", () => {
    const hosts = [
      { host: "runner-a", state: "failed" },
      { host: "runner-b", state: "active" },
    ];
    expect(monitor().check(T0, ciState(T0, { hosts })).active).toMatchObject([
      { rule: "controllerFailure", target: "runner-a" },
    ]);
  });

  it("cannot tell about CI from an unreadable snapshot, and ignores a server without one", () => {
    const server = monitor();
    server.check(T0, ciState(T0, { hosts: [{ host: "runner-a", state: "failed" }] }));
    const unreadable = { ...ciState(T0), state: "read_error" as const, snapshot: null };
    expect(server.check(T0 + MINUTE, unreadable)).toMatchObject({
      active: [{ rule: "controllerFailure", cantTell: true }],
      cantTell: expect.arrayContaining([expect.objectContaining({ rule: "jobWaiting" })]),
    });
    const unconfigured = { ...unreadable, state: "unconfigured" as const };
    expect(
      monitor()
        .check(T0, unconfigured)
        .cantTell.filter(({ machineId }) => machineId === null),
    ).toEqual([]);
  });
});
