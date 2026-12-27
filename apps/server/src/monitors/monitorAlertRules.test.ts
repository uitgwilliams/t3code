import {
  appendMonitorHistory,
  type HostMonitorSample,
  type MonitorAlertRule,
  type MonitorHistory,
} from "@t3tools/contracts/monitors";
import { DEFAULT_SERVER_SETTINGS, type MonitorAlertSettings } from "@t3tools/contracts/settings";
import { describe, expect, it } from "@effect/vitest";

import type { CiCurrentState } from "./CiSnapshotSource.ts";
import { parseCiSnapshot } from "./ciSnapshotParser.ts";
import {
  evaluateMachineLevels,
  evaluateMonitorAlerts,
  monitorAlertsState,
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
  options: {
    jobs?: unknown;
    hosts?: unknown[] | null;
    checkedAtMs?: Record<string, number | undefined> | null;
    extra?: Record<string, unknown> | undefined;
  } = {},
): CiCurrentState => {
  const { hosts = [], checkedAtMs = { [REPO]: atMs }, extra } = options;
  const jobs = "jobs" in options ? options.jobs : [];
  const parsed = parseCiSnapshot(
    new TextEncoder().encode(
      JSON.stringify({
        version: 3,
        updated_at: atMs / 1000,
        ...(jobs === undefined ? {} : { jobs }),
        ...(hosts === null ? {} : { pools: { bair: hosts } }),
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
        ...extra,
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
    controllerValidity: parsed.controllerValidity,
    droppedJobRows: parsed.droppedJobRows,
    droppedControllerRows: parsed.droppedControllerRows,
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
  initialRules: MonitorAlertSettings = DEFAULTS,
  start: MonitorAlertEntries = new Map(),
) => {
  let rules = initialRules;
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
    setRules: (next: MonitorAlertSettings) => {
      rules = next;
    },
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

  it("forgets the problems of a rule that is turned off", () => {
    const server = monitor();
    expect(server.at(T0, { memory: 30 }).active).toMatchObject([{ announcedAtMs: T0 }]);
    server.setRules({ ...DEFAULTS, memoryPressure: { enabled: false, percent: 20 } });
    expect(server.at(T0 + MINUTE, { memory: 30 }).active).toEqual([]);
    server.setRules(DEFAULTS);
    expect(server.at(T0 + 2 * MINUTE, { memory: 30 }).active).toMatchObject([
      { announcedAtMs: T0 + 2 * MINUTE },
    ]);
  });

  it("alerts for a job waiting 15 minutes, by the snapshot's own time", () => {
    const check = (waitedMs: number, status?: string) =>
      rulesOf(monitor().check(T0, ciState(T0, { jobs: [job(T0 - waitedMs, status)] })));
    expect(check(15 * MINUTE - SECOND)).toEqual([]);
    expect(check(15 * MINUTE)).toEqual(["jobWaiting"]);
    expect(check(60 * MINUTE, "in_progress")).toEqual([]);
  });

  const about = (state: ReturnType<typeof monitorAlertsState>, rule: MonitorAlertRule) =>
    state.active.some((alert) => alert.rule === rule)
      ? "alert"
      : state.cantTell.some((problem) => problem.rule === rule)
        ? "can't tell"
        : "clear";

  const controllerRow = (
    host: string,
    state: string | null,
    atMs = T0,
    extra: Record<string, unknown> = {},
  ) => ({
    host,
    state,
    measured_at: atMs / 1000,
    occupancy_valid_until: (atMs + 5 * MINUTE) / 1000,
    last_successful_poll: atMs / 1000,
    valid_until: (atMs + 5 * MINUTE) / 1000,
    ...extra,
  });

  it("alerts at once for a failed CI controller and names it", () => {
    const hosts = [
      controllerRow("runner-a", "failed", T0, { last_successful_poll: null, valid_until: 0 }),
      controllerRow("runner-b", "idle", T0),
    ];
    expect(monitor().check(T0, ciState(T0, { hosts })).active).toMatchObject([
      { rule: "controllerFailure", target: "runner-a" },
    ]);
  });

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
    const ci = ciState(T0, { hosts: [controllerRow("runner-a", state)] });
    expect(about(monitor().check(T0, ci), "controllerFailure")).toBe(expected);
  });

  it("keeps a prior controller failure as unknown when an idle heartbeat expires between publication and evaluation", () => {
    for (const row of [
      // Published deadline mirrors min(measured_at + 300, heartbeat + 600).
      {
        host: "runner-a",
        state: "idle",
        measured_at: T0 / 1000,
        occupancy_valid_until: (T0 + 5 * MINUTE) / 1000,
        valid_until: (T0 + SECOND) / 1000,
        last_successful_poll: (T0 - 599 * SECOND) / 1000,
      },
      // Without valid_until, falls back to the 600 s heartbeat window.
      {
        host: "runner-a",
        state: "idle",
        measured_at: T0 / 1000,
        last_successful_poll: (T0 - 599 * SECOND) / 1000,
      },
    ]) {
      const server = monitor();
      const failAt = T0 - 10 * SECOND;
      expect(
        server.check(
          failAt,
          ciState(failAt, {
            hosts: [
              controllerRow("runner-a", "failed", failAt, {
                last_successful_poll: null,
                valid_until: 0,
              }),
            ],
          }),
        ).active,
      ).toMatchObject([{ rule: "controllerFailure", target: "runner-a", cantTell: false }]);

      const idleSnap = ciState(T0, { hosts: [row] });
      // At T0 + 2 s the root snapshot is fresh, but the heartbeat is 601 s old.
      const expired = server.check(T0 + 2 * SECOND, idleSnap);
      expect(expired.active).toMatchObject([
        { rule: "controllerFailure", target: "runner-a", announcedAtMs: failAt, cantTell: true },
      ]);
      expect(expired.cantTell).toContainEqual(
        expect.objectContaining({ rule: "controllerFailure", target: "runner-a" }),
      );
    }
  });

  it("clears at exactly the controller heartbeat and deadline limits, and honors a shorter published deadline", () => {
    const checkAt = (row: Record<string, unknown>, evalAtMs: number) => {
      const server = monitor();
      const failAt = T0 - 10 * SECOND;
      server.check(
        failAt,
        ciState(failAt, {
          hosts: [
            controllerRow("runner-a", "failed", failAt, {
              last_successful_poll: null,
              valid_until: 0,
            }),
          ],
        }),
      );
      return server.check(evalAtMs, ciState(T0, { hosts: [row] }));
    };

    const withDeadline = {
      host: "runner-a",
      state: "idle",
      measured_at: T0 / 1000,
      occupancy_valid_until: (T0 + 5 * MINUTE) / 1000,
      valid_until: (T0 + SECOND) / 1000,
      last_successful_poll: (T0 - 599 * SECOND) / 1000,
    };
    const withoutDeadline = {
      host: "runner-a",
      state: "idle",
      measured_at: T0 / 1000,
      last_successful_poll: (T0 - 599 * SECOND) / 1000,
    };
    // Exactly 600 s old at T0 + 1 s -> clears.
    expect(checkAt(withDeadline, T0 + SECOND).active).toEqual([]);
    expect(checkAt(withoutDeadline, T0 + SECOND).active).toEqual([]);
    // 1 ms past the limit -> keeps prior failure as unknown.
    expect(checkAt(withDeadline, T0 + SECOND + 1).active).toMatchObject([
      { rule: "controllerFailure", cantTell: true },
    ]);
    expect(checkAt(withoutDeadline, T0 + SECOND + 1).active).toMatchObject([
      { rule: "controllerFailure", cantTell: true },
    ]);

    // A snapshot's own valid_until overrides the fallback 600 s window when published.
    const shorterPublished = {
      host: "runner-a",
      state: "idle",
      measured_at: T0 / 1000,
      occupancy_valid_until: (T0 + 5 * MINUTE) / 1000,
      valid_until: (T0 + 10 * SECOND) / 1000,
      last_successful_poll: (T0 - 100 * SECOND) / 1000,
    };
    expect(checkAt(shorterPublished, T0 + 10 * SECOND).active).toEqual([]);
    expect(checkAt(shorterPublished, T0 + 10 * SECOND + 1).active).toMatchObject([
      { rule: "controllerFailure", cantTell: true },
    ]);
  });

  it("raises on fresh down, never raises on expired down, and keeps intentional states clear without a heartbeat", () => {
    const freshStopped = {
      host: "runner-a",
      state: "stopped",
      measured_at: T0 / 1000,
      occupancy_valid_until: (T0 + 5 * MINUTE) / 1000,
      valid_until: 0,
      last_successful_poll: null,
    };
    expect(
      about(monitor().check(T0, ciState(T0, { hosts: [freshStopped] })), "controllerFailure"),
    ).toBe("alert");

    // Expired row occupancy deadline never raises.
    const expiredDown = {
      host: "runner-a",
      state: "failed",
      measured_at: (T0 - 299 * SECOND) / 1000,
      occupancy_valid_until: (T0 + SECOND) / 1000,
      valid_until: 0,
      last_successful_poll: null,
    };
    expect(
      about(
        monitor().check(T0 + SECOND, ciState(T0, { hosts: [expiredDown] })),
        "controllerFailure",
      ),
    ).toBe("alert");
    expect(
      about(
        monitor().check(T0 + 2 * SECOND, ciState(T0, { hosts: [expiredDown] })),
        "controllerFailure",
      ),
    ).toBe("can't tell");

    // Without occupancy_valid_until, measured_at uses the 5-minute row window.
    const measuredDown = {
      host: "runner-a",
      state: "failed",
      measured_at: (T0 - 299 * SECOND) / 1000,
    };
    expect(
      about(
        monitor().check(T0 + SECOND, ciState(T0, { hosts: [measuredDown] })),
        "controllerFailure",
      ),
    ).toBe("alert");
    expect(
      about(
        monitor().check(T0 + 2 * SECOND, ciState(T0, { hosts: [measuredDown] })),
        "controllerFailure",
      ),
    ).toBe("can't tell");

    // Intentional states stay clear even with valid_until: 0 and no or expired heartbeat,
    // as long as the row carries a real live time; no time at all is can't tell.
    for (const state of ["standby", "maintenance", "draining"] as const) {
      const noHb = {
        host: "runner-a",
        state,
        measured_at: T0 / 1000,
        occupancy_valid_until: (T0 + 5 * MINUTE) / 1000,
        valid_until: 0,
        last_successful_poll: null,
      };
      const oldHb = { ...noHb, last_successful_poll: (T0 - 900 * SECOND) / 1000 };
      const measuredOnly = { host: "runner-a", state, measured_at: T0 / 1000 };
      const noTime = { host: "runner-a", state };
      expect(about(monitor().check(T0, ciState(T0, { hosts: [noHb] })), "controllerFailure")).toBe(
        "clear",
      );
      expect(about(monitor().check(T0, ciState(T0, { hosts: [oldHb] })), "controllerFailure")).toBe(
        "clear",
      );
      expect(
        about(monitor().check(T0, ciState(T0, { hosts: [measuredOnly] })), "controllerFailure"),
      ).toBe("clear");
      expect(
        about(monitor().check(T0, ciState(T0, { hosts: [noTime] })), "controllerFailure"),
      ).toBe("can't tell");
    }
  });

  it("requires a real live time for controller rows across down, active, and intentional states", () => {
    const withPriorFailure = (row: Record<string, unknown>, evalAtMs = T0) => {
      const server = monitor();
      const failAt = T0 - 10 * SECOND;
      server.check(
        failAt,
        ciState(failAt, {
          hosts: [
            controllerRow("runner-a", "failed", failAt, {
              last_successful_poll: null,
              valid_until: 0,
            }),
          ],
        }),
      );
      return server.check(evalAtMs, ciState(T0, { hosts: [row] }));
    };

    // No time at all neither raises nor clears.
    for (const state of [
      "stopped",
      "failed",
      "idle",
      "busy",
      "standby",
      "maintenance",
      "draining",
    ]) {
      const bare = { host: "runner-a", state };
      expect(about(monitor().check(T0, ciState(T0, { hosts: [bare] })), "controllerFailure")).toBe(
        "can't tell",
      );
      expect(withPriorFailure(bare).active).toMatchObject([
        { rule: "controllerFailure", target: "runner-a", cantTell: true },
      ]);
    }

    // Unreadable measured_at is can't tell even next to a live occupancy deadline.
    for (const row of [
      controllerRow("runner-a", "stopped", T0, {
        measured_at: "bad",
        valid_until: 0,
        last_successful_poll: null,
      }),
      controllerRow("runner-a", "standby", T0, {
        measured_at: "bad",
        valid_until: 0,
        last_successful_poll: null,
      }),
      controllerRow("runner-a", "idle", T0, { measured_at: "bad" }),
      controllerRow("runner-a", "stopped", T0, {
        measured_at: 0,
        valid_until: 0,
        last_successful_poll: null,
      }),
      controllerRow("runner-a", "stopped", T0, { valid_until: "bad", last_successful_poll: null }),
    ]) {
      expect(about(monitor().check(T0, ciState(T0, { hosts: [row] })), "controllerFailure")).toBe(
        "can't tell",
      );
      expect(withPriorFailure(row).active).toMatchObject([
        { rule: "controllerFailure", target: "runner-a", cantTell: true },
      ]);
    }

    // Without occupancy_valid_until, an expired or zero valid_until overrides recent measured_at.
    for (const expiredValidUntil of [(T0 - SECOND) / 1000, 0]) {
      for (const state of ["stopped", "failed", "standby", "idle"] as const) {
        const row = {
          host: "runner-a",
          state,
          measured_at: T0 / 1000,
          valid_until: expiredValidUntil,
          ...(state === "idle" ? { last_successful_poll: T0 / 1000 } : {}),
        };
        expect(about(monitor().check(T0, ciState(T0, { hosts: [row] })), "controllerFailure")).toBe(
          "can't tell",
        );
        expect(withPriorFailure(row).active).toMatchObject([
          { rule: "controllerFailure", target: "runner-a", cantTell: true },
        ]);
      }
    }

    // Near-miss controls: without occupancy_valid_until, a live valid_until proves down and intentional rows.
    const liveStopped = {
      host: "runner-a",
      state: "stopped",
      measured_at: T0 / 1000,
      valid_until: (T0 + SECOND) / 1000,
    };
    const liveStandby = {
      host: "runner-a",
      state: "standby",
      valid_until: (T0 + SECOND) / 1000,
    };
    expect(
      about(
        monitor().check(T0 + SECOND, ciState(T0, { hosts: [liveStopped] })),
        "controllerFailure",
      ),
    ).toBe("alert");
    expect(
      about(
        monitor().check(T0 + SECOND + 1, ciState(T0, { hosts: [liveStopped] })),
        "controllerFailure",
      ),
    ).toBe("can't tell");
    expect(withPriorFailure(liveStandby, T0 + SECOND).active).toEqual([]);
    expect(withPriorFailure(liveStandby, T0 + SECOND + 1).active).toMatchObject([
      { rule: "controllerFailure", target: "runner-a", cantTell: true },
    ]);

    // Full publisher stopped and intentional rows with live occupancy_valid_until and valid_until: 0 still count.
    const fullStopped = {
      host: "runner-a",
      state: "stopped",
      measured_at: T0 / 1000,
      occupancy_valid_until: (T0 + SECOND) / 1000,
      valid_until: 0,
      last_successful_poll: null,
    };
    const fullStandby = { ...fullStopped, state: "standby" };
    expect(
      about(
        monitor().check(T0 + SECOND, ciState(T0, { hosts: [fullStopped] })),
        "controllerFailure",
      ),
    ).toBe("alert");
    expect(withPriorFailure(fullStandby, T0 + SECOND).active).toEqual([]);
    expect(withPriorFailure(fullStandby, T0 + SECOND + 1).active).toMatchObject([
      { rule: "controllerFailure", target: "runner-a", cantTell: true },
    ]);
  });

  it("requires a readable last_successful_poll for active controller rows even with a live valid_until", () => {
    for (const state of ["idle", "busy"] as const) {
      for (const badPoll of [undefined, null, "bad", 0] as const) {
        const row: Record<string, unknown> = {
          host: "runner-a",
          state,
          measured_at: T0 / 1000,
          occupancy_valid_until: (T0 + 5 * MINUTE) / 1000,
          valid_until: (T0 + 5 * MINUTE) / 1000,
        };
        if (badPoll !== undefined) row.last_successful_poll = badPoll;

        const server = monitor();
        expect(about(server.check(T0, ciState(T0, { hosts: [row] })), "controllerFailure")).toBe(
          "can't tell",
        );
        server.check(
          T0 + SECOND,
          ciState(T0 + SECOND, {
            hosts: [
              controllerRow("runner-a", "failed", T0 + SECOND, {
                last_successful_poll: null,
                valid_until: 0,
              }),
            ],
          }),
        );
        expect(
          server.check(T0 + 2 * SECOND, ciState(T0 + 2 * SECOND, { hosts: [row] })).active,
        ).toMatchObject([{ rule: "controllerFailure", target: "runner-a", cantTell: true }]);
      }

      // Near-miss control: the same row with a readable last_successful_poll clears the prior failure.
      const server = monitor();
      server.check(
        T0,
        ciState(T0, {
          hosts: [
            controllerRow("runner-a", "failed", T0, {
              last_successful_poll: null,
              valid_until: 0,
            }),
          ],
        }),
      );
      expect(
        server.check(
          T0 + SECOND,
          ciState(T0 + SECOND, { hosts: [controllerRow("runner-a", state, T0 + SECOND)] }),
        ).active,
      ).toEqual([]);
    }
  });

  it("never clears a controller when the parser dropped rows over its cap, while a kept down row still raises", () => {
    const padding = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        controllerRow(`runner-${String(index + 1).padStart(2, "0")}`, "idle", T0),
      );

    // 65 valid rows: parser keeps 64 and drops the 65th (which could contradict kept rows).
    const truncatedClear = monitor();
    const failAt = T0 - 10 * SECOND;
    truncatedClear.check(
      failAt,
      ciState(failAt, {
        hosts: [
          controllerRow("runner-a", "failed", failAt, {
            last_successful_poll: null,
            valid_until: 0,
          }),
        ],
      }),
    );
    const overCapWithIdle = ciState(T0, {
      hosts: [
        controllerRow("runner-a", "idle", T0),
        ...padding(63),
        controllerRow("runner-a", "failed", T0, { last_successful_poll: null, valid_until: 0 }),
      ],
    });
    expect(overCapWithIdle.snapshot!.pools!.bair!.items).toHaveLength(64);
    expect(overCapWithIdle.snapshot!.pools!.bair!.total).toBe(65);
    expect(truncatedClear.check(T0, overCapWithIdle).active).toMatchObject([
      { rule: "controllerFailure", target: "runner-a", announcedAtMs: failAt, cantTell: true },
    ]);

    // A kept fresh down row still raises even when rows were dropped over the cap.
    const overCapWithDown = ciState(T0, {
      hosts: [
        controllerRow("runner-b", "failed", T0, { last_successful_poll: null, valid_until: 0 }),
        ...padding(64),
      ],
    });
    const overCapDownState = monitor().check(T0, overCapWithDown);
    expect(overCapDownState.active).toMatchObject([
      { rule: "controllerFailure", target: "runner-b", cantTell: false },
    ]);
    expect(overCapDownState.cantTell).toContainEqual(
      expect.objectContaining({ rule: "controllerFailure", target: "runner-01" }),
    );

    // Near-miss control: exactly 64 valid rows (at the cap, none dropped) clears normally.
    const atCap = monitor();
    atCap.check(
      failAt,
      ciState(failAt, {
        hosts: [
          controllerRow("runner-a", "failed", failAt, {
            last_successful_poll: null,
            valid_until: 0,
          }),
        ],
      }),
    );
    const atCapState = atCap.check(
      T0,
      ciState(T0, { hosts: [controllerRow("runner-a", "idle", T0), ...padding(63)] }),
    );
    expect(atCapState.active).toEqual([]);
    expect(atCapState.cantTell.filter(({ rule }) => rule === "controllerFailure")).toEqual([]);
  });

  it("never clears a controller when the parser dropped an unreadable controller row, while a kept down row still raises", () => {
    const failAt = T0 - 10 * SECOND;
    const failedSnapshot = ciState(failAt, {
      hosts: [
        controllerRow("runner-a", "failed", failAt, {
          last_successful_poll: null,
          valid_until: 0,
        }),
      ],
    });

    for (const badRow of [{ bad: true }, { host: "/bad/host", state: "failed" }, "unreadable"]) {
      const server = monitor();
      server.check(failAt, failedSnapshot);
      const dropped = ciState(T0, { hosts: [controllerRow("runner-a", "idle", T0), badRow] });
      expect(dropped.snapshot!.pools!.bair!.items).toHaveLength(1);
      expect(dropped.snapshot!.pools!.bair!.total).toBe(1);
      expect(server.check(T0, dropped).active).toMatchObject([
        { rule: "controllerFailure", target: "runner-a", announcedAtMs: failAt, cantTell: true },
      ]);
    }

    // All controller rows unreadable on a fresh check is also can't tell.
    expect(
      about(monitor().check(T0, ciState(T0, { hosts: [{ bad: true }] })), "controllerFailure"),
    ).toBe("can't tell");

    // A kept fresh down row still raises beside an unreadable controller row.
    const withDown = ciState(T0, {
      hosts: [
        controllerRow("runner-b", "failed", T0, { last_successful_poll: null, valid_until: 0 }),
        controllerRow("runner-a", "idle", T0),
        { bad: true },
      ],
    });
    const downState = monitor().check(T0, withDown);
    expect(downState.active).toMatchObject([
      { rule: "controllerFailure", target: "runner-b", cantTell: false },
    ]);
    expect(downState.cantTell).toContainEqual(
      expect.objectContaining({ rule: "controllerFailure", target: "runner-a" }),
    );

    // Near-miss control: readable controller rows clear normally.
    const readable = monitor();
    readable.check(failAt, failedSnapshot);
    const cleared = readable.check(
      T0,
      ciState(T0, {
        hosts: [controllerRow("runner-a", "idle", T0), controllerRow("runner-b", "idle", T0)],
      }),
    );
    expect(cleared.active).toEqual([]);
    expect(cleared.cantTell.filter(({ rule }) => rule === "controllerFailure")).toEqual([]);
  });

  it.each<[string, () => CiCurrentState]>([
    [
      "jobs",
      () => ciState(T0, { jobs: ["unreadable"], hosts: [controllerRow("runner-a", "idle", T0)] }),
    ],
    [
      "recent",
      () =>
        ciState(T0, {
          hosts: [controllerRow("runner-a", "idle", T0)],
          extra: { recent: ["unreadable"] },
        }),
    ],
    [
      "history",
      () =>
        ciState(T0, {
          hosts: [controllerRow("runner-a", "idle", T0)],
          extra: { history: { bair: [{ bad: true }] } },
        }),
    ],
    [
      "other pools",
      () =>
        ciState(T0, {
          extra: {
            pools: { linux: [{ bad: true }], bair: [controllerRow("runner-a", "idle", T0)] },
          },
        }),
    ],
    [
      "over-cap controller repositories",
      () =>
        ciState(T0, {
          hosts: [
            controllerRow("runner-a", "idle", T0, {
              repos: Array.from({ length: 129 }, (_, i) => `example/r${i}`),
            }),
          ],
        }),
    ],
    [
      "unreadable controller repositories",
      () =>
        ciState(T0, {
          hosts: [controllerRow("runner-a", "idle", T0, { repos: ["not a repo"] })],
        }),
    ],
  ])("does not block controller clear on an unrelated dropped row in %s", (_, buildClear) => {
    const server = monitor();
    const failAt = T0 - 10 * SECOND;
    server.check(
      failAt,
      ciState(failAt, {
        hosts: [
          controllerRow("runner-a", "failed", failAt, {
            last_successful_poll: null,
            valid_until: 0,
          }),
        ],
      }),
    );
    const clearCi = buildClear();
    expect(clearCi.snapshot?.droppedRows).toBeGreaterThan(0);
    expect(clearCi.droppedControllerRows).toBe(0);
    const cleared = server.check(T0, clearCi);
    expect(cleared.active.filter(({ rule }) => rule === "controllerFailure")).toEqual([]);
    expect(cleared.cantTell.filter(({ rule }) => rule === "controllerFailure")).toEqual([]);
  });

  it("cannot tell about controllers when droppedControllerRows is missing", () => {
    const failAt = T0 - 10 * SECOND;
    const server = monitor();
    server.check(
      failAt,
      ciState(failAt, {
        hosts: [
          controllerRow("runner-a", "failed", failAt, {
            last_successful_poll: null,
            valid_until: 0,
          }),
        ],
      }),
    );
    const idleMissing: CiCurrentState = {
      ...ciState(T0, { hosts: [controllerRow("runner-a", "idle", T0)] }),
      droppedControllerRows: null,
    };
    expect(server.check(T0, idleMissing).active).toMatchObject([
      { rule: "controllerFailure", target: "runner-a", announcedAtMs: failAt, cantTell: true },
    ]);
    expect(about(monitor().check(T0, idleMissing), "controllerFailure")).toBe("can't tell");

    const emptyMissing: CiCurrentState = {
      ...ciState(T0, { hosts: [] }),
      droppedControllerRows: null,
    };
    expect(about(monitor().check(T0, emptyMissing), "controllerFailure")).toBe("can't tell");

    const downMissing: CiCurrentState = {
      ...ciState(T0, {
        hosts: [
          controllerRow("runner-a", "failed", T0, { last_successful_poll: null, valid_until: 0 }),
        ],
      }),
      droppedControllerRows: null,
    };
    expect(about(monitor().check(T0, downMissing), "controllerFailure")).toBe("alert");
  });

  it("treats active controller rows without a heartbeat time as can't tell", () => {
    for (const state of ["idle", "busy"] as const) {
      for (const row of [
        { host: "runner-a", state, measured_at: T0 / 1000 },
        { host: "runner-a", state, measured_at: T0 / 1000, last_successful_poll: null },
        { host: "runner-a", state, measured_at: T0 / 1000, last_successful_poll: 0 },
        {
          host: "runner-a",
          state,
          measured_at: T0 / 1000,
          occupancy_valid_until: (T0 + 5 * MINUTE) / 1000,
          valid_until: 0,
          last_successful_poll: null,
        },
      ]) {
        const server = monitor();
        // Neither raises on its own nor clears a prior failure.
        expect(about(server.check(T0, ciState(T0, { hosts: [row] })), "controllerFailure")).toBe(
          "can't tell",
        );
        server.check(
          T0 + SECOND,
          ciState(T0 + SECOND, {
            hosts: [
              controllerRow("runner-a", "failed", T0 + SECOND, {
                last_successful_poll: null,
                valid_until: 0,
              }),
            ],
          }),
        );
        expect(
          server.check(T0 + 2 * SECOND, ciState(T0 + 2 * SECOND, { hosts: [row] })).active,
        ).toMatchObject([{ rule: "controllerFailure", target: "runner-a", cantTell: true }]);
      }
    }
  });

  it("combines a fresh and an expired row on one host without clearing or false-raising", () => {
    const freshIdle = controllerRow("runner-a", "idle", T0);
    const expiredIdle = {
      host: "runner-a",
      state: "idle",
      measured_at: T0 / 1000,
      occupancy_valid_until: (T0 + 5 * MINUTE) / 1000,
      valid_until: (T0 + SECOND) / 1000,
      last_successful_poll: (T0 - 599 * SECOND) / 1000,
    };
    const expiredFailed = {
      host: "runner-a",
      state: "failed",
      measured_at: (T0 - 299 * SECOND) / 1000,
      occupancy_valid_until: (T0 + SECOND) / 1000,
      valid_until: 0,
      last_successful_poll: null,
    };
    const freshFailed = controllerRow("runner-a", "failed", T0, {
      last_successful_poll: null,
      valid_until: 0,
    });

    // Fresh idle + expired idle keeps a prior failure as unknown.
    const withPriorFailure = monitor();
    withPriorFailure.check(
      T0 - 10 * SECOND,
      ciState(T0 - 10 * SECOND, {
        hosts: [
          controllerRow("runner-a", "failed", T0 - 10 * SECOND, {
            last_successful_poll: null,
            valid_until: 0,
          }),
        ],
      }),
    );
    expect(
      withPriorFailure.check(T0 + 2 * SECOND, ciState(T0, { hosts: [freshIdle, expiredIdle] }))
        .active,
    ).toMatchObject([{ rule: "controllerFailure", target: "runner-a", cantTell: true }]);

    // Malformed validity fields or future timestamps fail closed to unknown.
    for (const bad of [
      { ...freshIdle, occupancy_valid_until: "bad" },
      { ...freshIdle, valid_until: "bad" },
      { ...freshIdle, measured_at: (T0 + 61 * SECOND) / 1000 },
      { ...freshIdle, last_successful_poll: (T0 + 61 * SECOND) / 1000 },
      { host: "runner-a", state: "failed", measured_at: "bad" },
    ]) {
      expect(about(monitor().check(T0, ciState(T0, { hosts: [bad] })), "controllerFailure")).toBe(
        "can't tell",
      );
    }

    // Fresh idle + expired failed neither raises nor clears.
    expect(
      about(
        monitor().check(T0 + 2 * SECOND, ciState(T0, { hosts: [freshIdle, expiredFailed] })),
        "controllerFailure",
      ),
    ).toBe("can't tell");

    // Fresh failed + expired idle still raises.
    expect(
      about(
        monitor().check(T0 + 2 * SECOND, ciState(T0, { hosts: [freshFailed, expiredIdle] })),
        "controllerFailure",
      ),
    ).toBe("alert");
  });

  const controllerTimeRow = (
    state: "failed" | "idle",
    field: "measured_at" | "last_successful_poll",
    withDeadlines: boolean,
    offsetMs: number,
  ): Record<string, unknown> => ({
    host: "runner-a",
    state,
    measured_at: (field === "measured_at" ? T0 + offsetMs : T0) / 1000,
    ...(state === "idle" || field === "last_successful_poll"
      ? { last_successful_poll: (field === "last_successful_poll" ? T0 + offsetMs : T0) / 1000 }
      : { last_successful_poll: null }),
    ...(withDeadlines
      ? {
          occupancy_valid_until: (T0 + 5 * MINUTE) / 1000,
          valid_until: state === "idle" ? (T0 + 5 * MINUTE) / 1000 : 0,
        }
      : {}),
  });

  const futureTimeCases = [
    ["measured_at", true, 0],
    ["measured_at", true, 1],
    ["measured_at", true, SECOND],
    ["measured_at", false, 0],
    ["measured_at", false, 1],
    ["measured_at", false, SECOND],
    ["last_successful_poll", true, 0],
    ["last_successful_poll", true, 1],
    ["last_successful_poll", true, SECOND],
    ["last_successful_poll", false, 0],
    ["last_successful_poll", false, 1],
    ["last_successful_poll", false, SECOND],
  ] as const;

  it.each(futureTimeCases)(
    "failed controller row with %s (deadlines=%s) at now+%dms raises at 0 and is can't tell when future",
    (field, withDeadlines, offsetMs) => {
      const state = monitor().check(
        T0,
        ciState(T0, { hosts: [controllerTimeRow("failed", field, withDeadlines, offsetMs)] }),
      );
      if (offsetMs > 0) {
        expect(state.active).toEqual([]);
        expect(state.cantTell).toContainEqual(
          expect.objectContaining({ rule: "controllerFailure", target: "runner-a" }),
        );
      } else {
        expect(state.active).toMatchObject([
          { rule: "controllerFailure", target: "runner-a", cantTell: false },
        ]);
      }
    },
  );

  it.each(futureTimeCases)(
    "healthy controller row with %s (deadlines=%s) at now+%dms clears at 0 and keeps prior failure as can't tell when future",
    (field, withDeadlines, offsetMs) => {
      const server = monitor();
      const failAt = T0 - 10 * SECOND;
      server.check(
        failAt,
        ciState(failAt, {
          hosts: [
            controllerRow("runner-a", "failed", failAt, {
              last_successful_poll: null,
              valid_until: 0,
            }),
          ],
        }),
      );
      const state = server.check(
        T0,
        ciState(T0, { hosts: [controllerTimeRow("idle", field, withDeadlines, offsetMs)] }),
      );
      if (offsetMs > 0) {
        expect(state.active).toMatchObject([
          { rule: "controllerFailure", target: "runner-a", announcedAtMs: failAt, cantTell: true },
        ]);
        expect(state.cantTell).toContainEqual(
          expect.objectContaining({ rule: "controllerFailure", target: "runner-a" }),
        );
      } else {
        expect(state.active).toEqual([]);
        expect(state.cantTell.filter(({ rule }) => rule === "controllerFailure")).toEqual([]);
      }
    },
  );

  it("cannot tell about a healthy controller that disappears, until it returns or its rule is off", () => {
    const server = monitor();
    expect(server.check(T0, ciState(T0, { hosts: null })).cantTell).toContainEqual(
      expect.objectContaining({ rule: "controllerFailure", target: null }),
    );
    expect(
      server
        .check(
          T0 + MINUTE,
          ciState(T0 + MINUTE, { hosts: [controllerRow("runner-a", "idle", T0 + MINUTE)] }),
        )
        .cantTell.filter(({ rule }) => rule === "controllerFailure"),
    ).toEqual([]);
    expect(
      server
        .check(T0 + 2 * MINUTE, ciState(T0 + 2 * MINUTE, { hosts: [] }))
        .cantTell.filter(({ rule }) => rule === "controllerFailure"),
    ).toMatchObject([{ target: "runner-a" }]);

    server.setRules({ ...DEFAULTS, controllerFailure: { enabled: false, minutes: 0 } });
    expect(
      server
        .check(T0 + 3 * MINUTE, ciState(T0 + 3 * MINUTE, { hosts: [] }))
        .cantTell.filter(({ rule }) => rule === "controllerFailure"),
    ).toEqual([]);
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

  it("clears and re-announces a waiting job despite an over-cap controller repo list", () => {
    const overCapController = {
      pools: {
        bair: [{ host: "host-a", repos: Array.from({ length: 129 }, (_, i) => `example/r${i}`) }],
      },
    };
    const runSequence = (extra?: Record<string, unknown>) => {
      const server = monitor();
      expect(server.check(T0, ciState(T0, { jobs: [job(T0 - 15 * MINUTE)] })).active).toMatchObject(
        [{ rule: "jobWaiting", announcedAtMs: T0 }],
      );
      for (let minute = 1; minute <= 11; minute++) {
        const atMs = T0 + minute * MINUTE;
        const quiet = ciState(atMs, { jobs: [], extra });
        expect(about(server.check(atMs, quiet), "jobWaiting")).toBe("clear");
      }
      const secondAtMs = T0 + 12 * MINUTE;
      return server.check(
        secondAtMs,
        ciState(secondAtMs, { jobs: [{ ...job(secondAtMs - 15 * MINUTE), id: 2 }] }),
      ).active;
    };
    expect(runSequence()).toMatchObject([{ rule: "jobWaiting", announcedAtMs: T0 + 12 * MINUTE }]);
    expect(runSequence(overCapController)).toMatchObject([
      { rule: "jobWaiting", announcedAtMs: T0 + 12 * MINUTE },
    ]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["recent", { recent: ["unreadable"] }],
    ["pools", { pools: { linux: [{ bad: true }] } }],
    ["history", { history: { bair: [{ bad: true }] } }],
  ])("does not block waiting-job clear on a dropped row in %s", (_, extra) => {
    const ci = ciState(T0, { jobs: [], extra });
    expect(ci.snapshot?.droppedRows).toBeGreaterThan(0);
    expect(about(monitor().check(T0, ci), "jobWaiting")).toBe("clear");
  });

  it.each<[string, unknown]>([
    ["an unreadable job row", ["unreadable"]],
    ["a jobs value that is not a list", "not-a-list"],
    ["a missing jobs list", undefined],
    [
      "more jobs than the cap",
      Array.from({ length: 201 }, (_, i) => ({
        id: i + 1,
        repo: REPO,
        status: "in_progress",
        since: T0 / 1000,
      })),
    ],
  ])("cannot tell about waiting jobs with %s", (_, jobs) => {
    const server = monitor();
    server.check(T0, ciState(T0, { jobs: [job(T0 - 15 * MINUTE)] }));
    const next = server.check(T0 + MINUTE, ciState(T0 + MINUTE, { jobs }));
    expect(next.active).toMatchObject([{ rule: "jobWaiting", cantTell: true }]);
    expect(about(monitor().check(T0, ciState(T0, { jobs })), "jobWaiting")).toBe("can't tell");
  });

  it("cannot tell about waiting jobs when droppedJobRows is missing", () => {
    const ci: CiCurrentState = { ...ciState(T0, { jobs: [] }), droppedJobRows: null };
    expect(about(monitor().check(T0, ci), "jobWaiting")).toBe("can't tell");
  });

  it("cannot tell about CI from a snapshot that expired after it was read", () => {
    const hosts = [
      controllerRow("runner-a", "failed", T0, { last_successful_poll: null, valid_until: 0 }),
    ];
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
    const announcedAfter = (
      interrupt: (server: ReturnType<typeof monitor>, atMs: number) => void,
    ) => {
      const server = monitor();
      server.at(T0, { memory: 30 });
      for (let atMs = T0 + MINUTE; atMs <= T0 + 11 * MINUTE; atMs += MINUTE) {
        server.at(atMs);
        if (atMs === T0 + 5 * MINUTE) interrupt(server, atMs + 10 * SECOND);
        server.report(atMs + 30 * SECOND);
      }
      return server.at(T0 + 12 * MINUTE, { memory: 30 }).active[0]?.announcedAtMs;
    };
    expect(announcedAfter((server, atMs) => server.fail(atMs))).toBe(T0);
    expect(announcedAfter((server, atMs) => server.report(atMs, { memory: 30 }))).toBe(T0);
    expect(announcedAfter((server, atMs) => server.report(atMs))).toBe(T0 + 12 * MINUTE);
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
    expect(server.receive(withoutDisks(T0 + 30 * SECOND))).toMatchObject({
      active: [],
      cantTell: missing,
    });
    expect(server.receive(withoutDisks(T0 + MINUTE))).toMatchObject({
      active: [],
      cantTell: missing,
    });
    expect(server.at(T0 + 90 * SECOND).cantTell).toEqual([]);
  });

  it("reports the same problems in the same order, however the sample lists them", () => {
    const [disk] = sample(T0, { freePercent: 5 }).disks;
    const disks = ["/a", "/b"].map((mount) => ({ ...disk!, mount }));
    const reported = (order: typeof disks) => {
      const server = monitor();
      server.receive({ ...sample(T0), disks: order });
      return server.check(T0).active;
    };
    expect(reported(disks)).toHaveLength(2);
    expect(reported(disks.toReversed())).toEqual(reported(disks));
  });

  it("cannot tell about CI from an unreadable snapshot, and ignores a server without one", () => {
    const server = monitor();
    server.check(T0, ciState(T0, { jobs: [job(T0 - 15 * MINUTE)] }));
    const unreadable = {
      ...ciState(T0),
      state: "read_error" as const,
      snapshot: null,
      repoChecks: null,
      controllerValidity: null,
      droppedJobRows: null,
      droppedControllerRows: null,
    };
    expect(server.check(T0 + MINUTE, unreadable)).toMatchObject({
      active: [{ rule: "jobWaiting", cantTell: true }],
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
