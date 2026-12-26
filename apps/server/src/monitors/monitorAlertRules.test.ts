import {
  appendMonitorHistory,
  DEFAULT_SERVER_SETTINGS,
  type HostMonitorSample,
  type MonitorAlertRule,
  type MonitorAlertSettings,
  type MonitorHistory,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import type { CiCurrentState } from "./CiSnapshotSource.ts";
import { parseCiSnapshot } from "./ciSnapshotParser.ts";
import {
  evaluateMachineLevels,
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

const REPO = "example/app";

/** A CI snapshot as the parser publishes it. */
const ciState = (
  atMs: number,
  {
    jobs = [],
    hosts = [],
    checkedAtMs = { [REPO]: atMs },
  }: {
    jobs?: unknown[];
    hosts?: unknown[];
    checkedAtMs?: Record<string, number | undefined> | null;
  } = {},
): CiCurrentState => {
  const parsed = parseCiSnapshot(
    new TextEncoder().encode(
      JSON.stringify({
        version: 3,
        updated_at: atMs / 1000,
        jobs,
        pools: { bair: hosts },
        active_repos: checkedAtMs === null ? undefined : Object.keys(checkedAtMs),
        repo_checked_at:
          checkedAtMs === null
            ? undefined
            : Object.fromEntries(
                Object.entries(checkedAtMs).map(([repo, ms]) => [
                  repo,
                  ms === undefined ? undefined : ms / 1000,
                ]),
              ),
      }),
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
    repoChecks: parsed.repoChecks,
  };
};
const job = (sinceMs: number, status = "queued") => ({
  id: 1,
  repo: REPO,
  status,
  since: sinceMs / 1000,
});

/** One server's checks: what it holds between them and what clients see. */
const monitor = (
  rules: MonitorAlertSettings = DEFAULTS,
  start: MonitorAlertEntries = new Map(),
) => {
  let entries = start;
  let previousAtMs: number | null = null;
  let history: MonitorHistory = { recent: [], minute: [] };
  let latest: HostMonitorSample | null = null;
  let failed = false;
  const machine = () => ({ id: "local", latest, failed, recent: history.recent });
  const result = (atMs: number) => {
    entries = evaluateMachineLevels(machine(), rules, entries, atMs);
    return monitorAlertsState(entries);
  };
  const check = (nowMs: number, ci: CiCurrentState | null = null) => {
    entries = evaluateMonitorAlerts(
      { machine: machine(), ci },
      rules,
      entries,
      previousAtMs,
      nowMs,
    );
    previousAtMs = nowMs;
    return monitorAlertsState(entries);
  };
  const receive = (next: HostMonitorSample) => {
    latest = next;
    failed = false;
    history = appendMonitorHistory(history, next);
    return result(next.sampledAtMs);
  };
  const report = (atMs: number, levels?: Levels) => receive(sample(atMs, levels));
  return {
    /** The once-a-minute check. */
    check,
    /** One sample from the collector, between two minute checks. */
    report,
    receive,
    /** A failed or invalid sample from the collector. */
    fail: (atMs: number) => {
      failed = true;
      return result(atMs);
    },
    /** A sample that arrives together with a minute check. */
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
      { host: "runner-b", state: "idle" },
    ];
    expect(monitor().check(T0, ciState(T0, { hosts })).active).toMatchObject([
      { rule: "controllerFailure", target: "runner-a" },
    ]);
  });

  const about = (state: ReturnType<typeof monitorAlertsState>, rule: MonitorAlertRule) =>
    state.active.some((alert) => alert.rule === rule)
      ? "alert"
      : state.cantTell.some((problem) => problem.rule === rule)
        ? "can't tell"
        : "clear";

  it.each([
    ["stopped", "alert"],
    ["failed", "alert"],
    ["idle", "clear"],
    ["busy", "clear"],
    ["draining", "clear"],
    ["standby", "clear"],
    ["maintenance", "clear"],
    ["unknown", "can't tell"],
    ["offline", "can't tell"],
    ["unreachable", "can't tell"],
    ["stale_heartbeat", "can't tell"],
    ["some-new-word", "can't tell"],
    [null, "can't tell"],
  ])("reads the controller state %s as: %s", (state, expected) => {
    const ci = ciState(T0, { hosts: [{ host: "runner-a", state }] });
    expect(about(monitor().check(T0, ci), "controllerFailure")).toBe(expected);
  });

  it("does not count a waiting job without a date as waiting since 1970", () => {
    for (const since of [0, -1, null]) {
      const ci = ciState(T0, { jobs: [{ ...job(T0), since }] });
      expect(about(monitor().check(T0, ci), "jobWaiting")).toBe("can't tell");
    }
  });

  const manyRepos = (count: number) =>
    Object.fromEntries([
      ...Array.from({ length: count - 1 }, (_, index) => [`example/r${index}`, T0]),
      [REPO, T0],
    ]);

  it.each<[string, Record<string, number | undefined> | null, number, string]>([
    ["over the limit at its check", { [REPO]: T0 }, 15 * MINUTE, "alert"],
    ["over the limit only by the file's time", { [REPO]: T0 - MINUTE }, 15 * MINUTE, "clear"],
    ["checked exactly 5 minutes ago", { [REPO]: T0 - 5 * MINUTE }, 6 * MINUTE, "clear"],
    ["checked over 5 minutes ago", { [REPO]: T0 - 5 * MINUTE - 1000 }, 6 * MINUTE, "can't tell"],
    ["over the limit at an old check", { [REPO]: T0 - 9 * MINUTE }, 24 * MINUTE, "alert"],
    [
      "with another active repository not checked",
      { [REPO]: T0, "example/b": undefined },
      0,
      "can't tell",
    ],
    [
      "over the limit beside one not checked",
      { [REPO]: T0, "example/b": undefined },
      15 * MINUTE,
      "alert",
    ],
    ["with no check times at all", null, 15 * MINUTE, "can't tell"],
    [
      "over the limit beside an unreadable name",
      { "not a repository": T0, [REPO]: T0 },
      15 * MINUTE,
      "alert",
    ],
    [
      "under the limit beside an unreadable name",
      { "not a repository": T0, [REPO]: T0 },
      0,
      "can't tell",
    ],
    ["over the limit in a list over the cap", manyRepos(129), 15 * MINUTE, "alert"],
    ["under the limit in a list over the cap", manyRepos(129), 0, "can't tell"],
    ["under the limit in a list at the cap", manyRepos(128), 0, "clear"],
  ])("judges a job %s", (_, checkedAtMs, waitedMs, expected) => {
    const ci = ciState(T0, { jobs: [job(T0 - waitedMs)], checkedAtMs });
    expect(about(monitor().check(T0, ci), "jobWaiting")).toBe(expected);
  });

  it("alerts for a late job beside one whose repository cannot be read", () => {
    const unreadable = { ...job(T0), id: 2, repo: "not a repository" };
    const check = (waitedMs: number) => {
      const ci = ciState(T0, { jobs: [unreadable, job(T0 - waitedMs)] });
      return about(monitor().check(T0, ci), "jobWaiting");
    };
    expect(check(15 * MINUTE)).toBe("alert");
    expect(check(0)).toBe("can't tell");
  });

  it("cannot tell about CI from a snapshot that expired after it was read", () => {
    const hosts = [{ host: "runner-a", state: "failed" }];
    const late = ciState(T0, { hosts, jobs: [job(T0 - 15 * MINUTE)] });
    const quiet = ciState(T0);
    const lastMs = T0 + 3 * MINUTE;
    expect(rulesOf(monitor().check(lastMs, late))).toEqual(["controllerFailure", "jobWaiting"]);
    expect(about(monitor().check(lastMs, quiet), "jobWaiting")).toBe("clear");
    const expired = monitor().check(lastMs + 1, late);
    expect(about(expired, "jobWaiting")).toBe("can't tell");
    expect(about(expired, "controllerFailure")).toBe("can't tell");
    expect(about(monitor().check(lastMs + 1, quiet), "jobWaiting")).toBe("can't tell");
  });

  it("starts the 10 clear minutes again after a failed sample between two checks", () => {
    const clearAfter = (interrupt: (server: ReturnType<typeof monitor>, atMs: number) => void) => {
      const server = monitor();
      server.at(T0, { memory: 30 });
      for (let atMs = T0 + MINUTE; atMs <= T0 + 11 * MINUTE; atMs += MINUTE) {
        server.at(atMs);
        if (atMs === T0 + 5 * MINUTE) interrupt(server, atMs + 10 * SECOND);
        server.report(atMs + 30 * SECOND);
      }
      return server.saved();
    };
    expect(clearAfter((server, atMs) => server.fail(atMs))).toHaveLength(1);
    expect(clearAfter((server, atMs) => server.report(atMs, { memory: 30 }))).toHaveLength(1);
    expect(clearAfter((server, atMs) => server.report(atMs))).toEqual([]);
  });

  it("cannot tell about levels after a failed sample, and does not blame the machine", () => {
    const server = monitor();
    server.at(T0, { memory: 30 });
    server.fail(T0 + 10 * SECOND);
    const state = server.check(T0 + MINUTE);
    expect(state.active).toMatchObject([{ rule: "memoryPressure", cantTell: true }]);
    expect(about(state, "diskSpace")).toBe("can't tell");
    expect(about(state, "machineUnreachable")).toBe("clear");
  });

  it("gives up the levels of a collector that went silent", () => {
    const server = monitor();
    server.at(T0);
    expect(about(server.check(T0 + MINUTE), "diskSpace")).toBe("clear");
    expect(about(server.check(T0 + 2 * MINUTE), "diskSpace")).toBe("can't tell");
  });

  it("cannot tell about a healthy disk that disappears, until it returns", () => {
    const server = monitor();
    const withoutDisks = (atMs: number) => ({ ...sample(atMs), disks: [] });
    expect(server.check(T0).cantTell).toContainEqual(
      expect.objectContaining({ rule: "diskSpace", target: null }),
    );
    expect(server.at(T0).cantTell).toEqual([]);
    const missing = [{ rule: "diskSpace", target: "/data" }];
    expect(server.receive(withoutDisks(T0 + 30 * SECOND)).cantTell).toMatchObject(missing);
    expect(server.receive(withoutDisks(T0 + MINUTE)).cantTell).toMatchObject(missing);
    expect(server.saved()).toEqual([]);
    expect(server.at(T0 + 90 * SECOND).cantTell).toEqual([]);
  });

  it("cannot tell about a healthy controller that disappears, until its rule is off", () => {
    const hosts = [{ host: "runner-a", state: "idle" }];
    const before = evaluateMonitorAlerts(
      {
        machine: { id: "local", latest: null, failed: false, recent: [] },
        ci: ciState(T0, { hosts }),
      },
      DEFAULTS,
      new Map(),
      null,
      T0,
    );
    const after = (rules: MonitorAlertSettings) =>
      monitor(rules, before)
        .check(T0 + MINUTE, ciState(T0 + MINUTE))
        .cantTell.filter(({ rule }) => rule === "controllerFailure");
    expect(after(DEFAULTS)).toMatchObject([{ target: "runner-a" }]);
    expect(after({ ...DEFAULTS, controllerFailure: { enabled: false, minutes: 0 } })).toEqual([]);
  });

  it("saves the same problems in the same order, however the sample lists them", () => {
    const [disk] = sample(T0, { freePercent: 5 }).disks;
    const disks = ["/a", "/b"].map((mount) => ({ ...disk!, mount }));
    const saved = (order: typeof disks) => {
      const server = monitor();
      server.receive({ ...sample(T0), disks: order });
      server.check(T0);
      return server.saved();
    };
    expect(saved(disks)).toHaveLength(2);
    expect(saved(disks.toReversed())).toEqual(saved(disks));
  });

  it("cannot tell about CI from an unreadable snapshot, and ignores a server without one", () => {
    const server = monitor();
    server.check(T0, ciState(T0, { hosts: [{ host: "runner-a", state: "failed" }] }));
    const unreadable = {
      ...ciState(T0),
      state: "read_error" as const,
      snapshot: null,
      repoChecks: null,
    };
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
