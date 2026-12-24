import { MonitorsFeedEvent } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { parseCiSnapshot } from "./ciSnapshotParser.ts";

const encodeFeed = Schema.encodeUnknownSync(MonitorsFeedEvent);

const enc = (value: unknown) =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value));

const parseOk = (value: unknown) => {
  const res = parseCiSnapshot(enc(value));
  expect(res.kind).toBe("ok");
  if (res.kind !== "ok") throw new Error(`Expected ok, got ${res.kind}`);
  return res.snapshot;
};

describe("parseCiSnapshot", () => {
  it("drops sensitive/unused fields, strips control chars, bounds strings, and rejects __proto__ keys", () => {
    const rawJson = `{
      "version": 3,
      "updated_at": 1000,
      "poll_failed": false,
      "errors": ["secret-err-1", "secret-err-2"],
      "api_requests": { "acct_alpha": 10, "acct_beta": 20 },
      "default_branches": { "org-a/app": "main" },
      "active_runs": { "org-a/app": [99887766551] },
      "pool_notes": ["internal note"],
      "limits": {
        "__proto__": { "slots": 99 },
        "constructor": { "slots": 99 },
        "bair": { "slots": 4, "timeout": 1800 }
      },
      "history": {
        "__proto__": [{ "at": 1000, "running": 1, "queued": 0 }],
        "bair": [{
          "at": 1000,
          "running": 2,
          "queued": 1,
          "hosts": { "__proto__": { "running": 9, "queued": 9 }, "host-a": { "running": 2, "queued": 1 } }
        }]
      },
      "pools": {
        "linux": [{ "unit": "runner-1\\u0000\\u0007", "state": "idle\\r\\n" }],
        "bair": [{
          "unit": "ctrl-a",
          "host": "host-a",
          "state": "busy",
          "slots": 4,
          "active_jobs": 2,
          "vms": 2,
          "queue_depth": 1,
          "measured_at": 999,
          "last_successful_poll": 998,
          "hold_reason": "cooldown\\u0000 active",
          "token_expires_epoch": 999999,
          "controller_sha256": "deadbeef01",
          "config_sha256": "deadbeef02",
          "repos": ["org-a/app"],
          "overflow_repos": ["org-a/extra"],
          "overflow_mode": "normal",
          "overflow_active_jobs": 1,
          "installed_config": {
            "repos": ["org-a/app"],
            "overflow_repos": ["org-a/extra"],
            "max_parallel": 4,
            "overflow_after_seconds": 120,
            "overflow_max_parallel": 1
          },
          "limits": {
            "max_parallel": 2,
            "max_job_minutes": 45,
            "labels": ["secret-label"],
            "job_label": "secret-job-label"
          }
        }]
      },
      "jobs": [{
        "id": 712345678901,
        "repo": "org-a/app",
        "workflow": "CI\\u001f",
        "name": "${"x".repeat(300)}",
        "pool": "bair",
        "pr": 42,
        "branch": "feat/demo",
        "runner": "r-1",
        "status": "in_progress",
        "since": 950,
        "estimate": 120.5,
        "bair_host": "host-a",
        "head_sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "labels": ["private-runner-label"]
      }],
      "recent": [{
        "id": "712345678902",
        "repo": "org-a/app",
        "workflow": "CI",
        "name": "test",
        "conclusion": "success",
        "pr": null,
        "branch": "main",
        "finished": 990,
        "duration": 55
      }]
    }`;

    const snap = parseOk(rawJson);
    expect(({} as Record<string, unknown>).slots).toBeUndefined();
    expect(Object.keys(snap.limits!)).toEqual(["bair"]);
    expect(Object.keys(snap.history!)).toEqual(["bair"]);
    expect(Object.keys(snap.history!.bair!.points[0]!.hosts!)).toEqual(["host-a"]);
    expect(snap.droppedRows).toBe(4); // 2 in limits, 1 in history, 1 in history.hosts
    expect(snap.pools!.linux!.items[0]).toEqual({ unit: "runner-1", state: "idle", vms: null });
    expect(snap.pools!.bair!.items[0]!.holdReason).toBe("cooldown active");
    expect(snap.jobs!.items[0]!.name).toHaveLength(120);
    expect(snap.jobs!.items[0]!.workflow).toBe("CI");

    const serialized = JSON.stringify(snap);
    for (const forbidden of [
      "secret-err-1",
      "acct_alpha",
      "internal note",
      "deadbeef01",
      "deadbeef02",
      "999999",
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "private-runner-label",
      "secret-label",
      "secret-job-label",
      "99887766551",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("distinguishes missing, real empty, and wrong-typed sections, drops bad rows, and avoids fake defaults", () => {
    // Missing sections stay null with 0 droppedRows.
    const minimal = parseOk({ version: 3, updated_at: 1000 });
    expect(minimal).toMatchObject({
      pollFailed: null,
      errorCount: null,
      apiRequestsTotal: null,
      limits: null,
      history: null,
      pools: null,
      jobs: null,
      recent: null,
      droppedRows: 0,
    });

    // Real empty sections stay empty; wrong-typed sections become null and increment droppedRows.
    const mixed = parseOk({
      version: 3,
      updated_at: 1000,
      limits: [],
      history: 42,
      pools: {
        linux: [],
        win: "bad",
        bair: [{ host: "host-a", slots: "bad", state: 99, active_jobs: -1 }, { bad: true }],
      },
      jobs: [{ status: "queued", name: "build" }, "garbage", { status: "queued" }],
      recent: "bad",
    });
    expect(mixed.limits).toBeNull();
    expect(mixed.history).toBeNull();
    expect(mixed.recent).toBeNull();
    expect(mixed.pools!.linux).toEqual({ items: [], total: 0 });
    expect(mixed.pools!.win).toBeNull();
    expect(mixed.pools!.g3).toBeNull();
    expect(mixed.pools!.bair!.items).toHaveLength(1);
    expect(mixed.pools!.bair!.items[0]).toMatchObject({
      host: "host-a",
      state: null,
      slots: null,
      activeJobs: null,
      vms: null,
      queueDepth: null,
    });
    expect(mixed.jobs).toEqual({
      items: [
        {
          jobId: null,
          repo: null,
          workflow: null,
          name: "build",
          pool: null,
          pr: null,
          branch: null,
          runner: null,
          status: "queued",
          sinceMs: null,
          estimateSec: null,
          bairHost: null,
        },
      ],
      total: 1,
    });
    // wrong-typed sections: limits(1), history(1), pools.win(1), recent(1) + bad rows: bair(1), jobs(2) = 7
    expect(mixed.droppedRows).toBe(7);
  });

  it("enforces caps with real totals and bounds output size for a near-2 MiB adversarial file", () => {
    const hugeStr = "a".repeat(5000);
    const snap = parseOk({
      version: 3,
      updated_at: 1000,
      history: {
        bair: Array.from({ length: 90 }, (_, i) => ({ at: 1000 + i, running: i % 3, queued: 0 })),
      },
      pools: {
        linux: Array.from({ length: 80 }, (_, i) => ({ unit: `u-${i}`, state: "idle" })),
        bair: [
          {
            host: "host-a",
            slot_holds: {
              version: 1,
              updated_at: 1000,
              holds: Array.from({ length: 80 }, (_, i) => ({ code: `c-${i}`, detail: hugeStr })),
            },
          },
        ],
      },
      jobs: Array.from({ length: 250 }, (_, i) => ({
        id: 1000 + i,
        name: hugeStr,
        status: "in_progress",
      })),
      recent: Array.from({ length: 80 }, (_, i) => ({
        id: 2000 + i,
        name: hugeStr,
        conclusion: "success",
      })),
    });
    expect(snap.history!.bair!.points).toHaveLength(60);
    expect(snap.history!.bair!.total).toBe(90);
    expect(snap.history!.bair!.points[0]!.atMs).toBe(1_030_000);
    expect(snap.pools!.linux!.items).toHaveLength(64);
    expect(snap.pools!.linux!.total).toBe(80);
    expect(snap.pools!.bair!.items[0]!.slotHolds.holds.items).toHaveLength(64);
    expect(snap.pools!.bair!.items[0]!.slotHolds.holds.total).toBe(80);
    expect(snap.jobs!.items).toHaveLength(200);
    expect(snap.jobs!.total).toBe(250);
    expect(snap.recent!.items).toHaveLength(50);
    expect(snap.recent!.total).toBe(80);
    expect(Buffer.byteLength(JSON.stringify(snap), "utf8")).toBeLessThan(200 * 1024);
  });

  it("validates strict link patterns for repo, jobId, and pr, emitting no URLs", () => {
    const snap = parseOk({
      version: 3,
      updated_at: 1000,
      jobs: [
        { id: 712345678901, repo: "org-a/repo.js", pr: 123, name: "good", status: "queued" },
        {
          id: "bad-id",
          repo: "https://example.com/a/b",
          pr: -5,
          name: "bad-1",
          status: "queued",
        },
        { id: 0, repo: "../escape", pr: "12?x=1", name: "bad-2", status: "queued" },
        { id: "987654321098", repo: "org-a/..", pr: "0", name: "bad-3", status: "queued" },
      ],
    });
    expect(snap.jobs!.items[0]).toMatchObject({
      jobId: "712345678901",
      repo: "org-a/repo.js",
      pr: 123,
    });
    expect(snap.jobs!.items[1]).toMatchObject({ jobId: null, repo: null, pr: null });
    expect(snap.jobs!.items[2]).toMatchObject({ jobId: null, repo: null, pr: null });
    expect(snap.jobs!.items[3]).toMatchObject({ jobId: "987654321098", repo: null, pr: null });
  });

  it("handles Amendment A1 g3_overflow_* and prefers per-host limits over installed_config without silent merge", () => {
    const snap = parseOk({
      version: 3,
      updated_at: 1000,
      pools: {
        bair: [
          {
            host: "host-both",
            g3_overflow_configured: true,
            g3_overflow_eligible: true,
            g3_overflow_reason: "ready",
            installed_config: {
              max_parallel: 4,
              overflow_after_seconds: 180,
              overflow_max_parallel: 1,
            },
            limits: {
              max_parallel: 2,
              max_job_minutes: 60,
              labels: ["dropped"],
              job_label: "dropped",
            },
          },
          {
            host: "host-wrong",
            g3_overflow_configured: "yes",
            g3_overflow_eligible: 1,
            g3_overflow_reason: 42,
            limits: "bad",
          },
          { host: "host-absent" },
        ],
      },
    });
    const [both, wrong, absent] = snap.pools!.bair!.items;
    expect(both).toMatchObject({
      g3OverflowConfigured: true,
      g3OverflowEligible: true,
      g3OverflowReason: "ready",
      installedConfig: { maxParallel: 4, overflowAfterSec: 180, overflowMaxParallel: 1 },
      limits: {
        maxParallel: 2,
        maxJobMinutes: 60,
        overflowAfterSec: null,
        overflowMaxParallel: null,
      },
      effectiveLimits: {
        maxParallel: { value: 2, source: "limits" },
        maxJobMinutes: { value: 60, source: "limits" },
        overflowAfterSec: { value: 180, source: "installed_config" },
        overflowMaxParallel: { value: 1, source: "installed_config" },
      },
    });
    expect(wrong).toMatchObject({
      g3OverflowConfigured: null,
      g3OverflowEligible: null,
      g3OverflowReason: null,
      limits: null,
    });
    expect(absent).toMatchObject({
      g3OverflowConfigured: null,
      g3OverflowEligible: null,
      g3OverflowReason: null,
      limits: null,
      installedConfig: null,
      effectiveLimits: {
        maxParallel: null,
        maxJobMinutes: null,
        overflowAfterSec: null,
        overflowMaxParallel: null,
      },
    });
  });

  it("parses slot_holds statuses, unknown codes verbatim, and all Amendment A2 coverage branches", () => {
    const snap = parseOk({
      version: 3,
      updated_at: 1000,
      pools: {
        bair: [
          { host: "h-none" },
          { host: "h-bad-type", slot_holds: "malformed" },
          { host: "h-bad-holds", slot_holds: { version: 1, updated_at: 1000, holds: "nope" } },
          { host: "h-v2", slot_holds: { version: 2, updated_at: 1000, holds: [] } },
          {
            host: "h-scope-host",
            slot_holds: {
              version: 1,
              updated_at: 1000,
              scope: "host",
              repo: "org-a/app",
              holds: [
                {
                  code: "custom_future_code",
                  slots: 1,
                  repo: "org-a/app",
                  job: 700000000001,
                  detail: "raw",
                  cooldown_s: 30,
                  retry_s: 10,
                },
                { bad: true },
              ],
            },
          },
          {
            host: "h-scope-other",
            slot_holds: { version: 1, updated_at: 1000, scope: "overflow", holds: [] },
          },
          {
            host: "h-repo-only",
            slot_holds: { version: 1, updated_at: 1000, repo: "org-a/app", holds: [] },
          },
          {
            host: "h-slots-both",
            slot_holds: {
              version: 1,
              updated_at: 1000,
              active_slots: 1,
              max_slots: 2,
              holds: [],
            },
          },
          {
            host: "h-g3-partial-empty",
            g3_overflow_configured: true,
            slot_holds: { version: 1, updated_at: 1000, holds: [] },
          },
          {
            host: "h-one-slot-unknown",
            g3_overflow_configured: true,
            slot_holds: { version: 1, updated_at: 1000, active_slots: 1, holds: [] },
          },
          {
            host: "h-unknown",
            slot_holds: { version: 1, updated_at: 1000, holds: [] },
          },
        ],
      },
    });
    const byHost = Object.fromEntries(snap.pools!.bair!.items.map((h) => [h.host, h.slotHolds]));
    expect(byHost["h-none"]).toMatchObject({ status: "not_reported", coverage: null });
    expect(byHost["h-bad-type"]).toMatchObject({ status: "malformed", coverage: null });
    expect(byHost["h-bad-holds"]).toMatchObject({ status: "malformed", coverage: null });
    expect(byHost["h-v2"]).toMatchObject({
      status: "unsupported_version",
      receivedVersion: 2,
      expectedVersion: 1,
      coverage: null,
    });
    expect(byHost["h-scope-host"]).toMatchObject({
      status: "reported",
      coverage: "host",
      scope: "host",
      repo: "org-a/app",
      holds: {
        total: 1,
        items: [
          {
            code: "custom_future_code",
            slots: 1,
            repo: "org-a/app",
            jobId: "700000000001",
            detail: "raw",
            cooldownSec: 30,
            retrySec: 10,
          },
        ],
      },
    });
    expect(byHost["h-scope-other"]).toMatchObject({ status: "no_reason", coverage: "partial" });
    expect(byHost["h-repo-only"]).toMatchObject({
      status: "no_reason",
      coverage: "partial",
      repo: "org-a/app",
    });
    expect(byHost["h-slots-both"]).toMatchObject({
      status: "no_reason",
      coverage: "host",
      activeSlots: 1,
      maxSlots: 2,
    });
    expect(byHost["h-g3-partial-empty"]).toMatchObject({
      status: "no_reason",
      coverage: "partial",
      holds: { items: [], total: 0 },
    });
    expect(byHost["h-one-slot-unknown"]).toMatchObject({
      status: "no_reason",
      coverage: "unknown",
    });
    expect(byHost["h-unknown"]).toMatchObject({ status: "no_reason", coverage: "unknown" });
    expect(snap.droppedRows).toBe(1);
  });

  it("marks non-empty slot_holds with all invalid rows as malformed while keeping dropped count", () => {
    const snap = parseOk({
      version: 3,
      updated_at: 1000,
      pools: {
        bair: [
          {
            host: "h-all-invalid",
            slot_holds: { version: 1, updated_at: 1000, holds: [{ bad: 1 }, "nope"] },
          },
          {
            host: "h-empty",
            slot_holds: { version: 1, updated_at: 1000, holds: [] },
          },
          {
            host: "h-mixed",
            slot_holds: { version: 1, updated_at: 1000, holds: [{ code: "cooldown" }, { bad: 1 }] },
          },
        ],
      },
    });
    const byHost = Object.fromEntries(snap.pools!.bair!.items.map((h) => [h.host, h.slotHolds]));
    expect(byHost["h-all-invalid"]).toMatchObject({
      status: "malformed",
      coverage: null,
      holds: { items: [], total: 0 },
    });
    expect(byHost["h-empty"]).toMatchObject({ status: "no_reason" });
    expect(byHost["h-mixed"]).toMatchObject({ status: "reported", holds: { total: 1 } });
    expect(snap.droppedRows).toBe(3);
  });

  it("counts invalid, over-cap, and wrong-typed repos across row, overflow, and installed_config", () => {
    const overCap = Array.from({ length: 131 }, (_, i) => `org-a/repo-${i}`);
    const snap = parseOk({
      version: 3,
      updated_at: 1000,
      pools: {
        bair: [
          {
            host: "h-repos",
            repos: [...overCap, "not-a-repo"],
            overflow_repos: "wrong-type",
            installed_config: {
              repos: ["org-a/ok", "../bad"],
              overflow_repos: 123,
            },
          },
        ],
      },
    });
    const host = snap.pools!.bair!.items[0]!;
    expect(host.repos).toHaveLength(128);
    expect(host.overflowRepos).toBeNull();
    expect(host.installedConfig?.repos).toEqual(["org-a/ok"]);
    expect(host.installedConfig?.overflowRepos).toBeNull();
    // repos: 3 over-cap + 1 invalid = 4; overflow_repos: 1; installed_config.repos: 1 invalid; installed_config.overflow_repos: 1 => 7
    expect(snap.droppedRows).toBe(7);
  });

  it("F-3: guards every converted/summed number in Part 2 and encodes every result with MonitorsFeedEvent", () => {
    const maxSafeSec = Math.floor(Number.MAX_SAFE_INTEGER / 1000);
    // Root updated_at overflow -> parse_error.
    expect(parseCiSnapshot(enc('{"version":3,"updated_at":1e308}'))).toEqual({
      kind: "parse_error",
    });
    expect(parseCiSnapshot(enc({ version: 3, updated_at: maxSafeSec + 1 }))).toEqual({
      kind: "parse_error",
    });
    expect(parseCiSnapshot(enc('{"version":1e308,"updated_at":1000}'))).toEqual({
      kind: "parse_error",
    });

    // Optional timestamps overflow -> null; required history.at overflow -> row dropped & counted;
    // slot_holds.updated_at overflow -> malformed; api_requests sum overflow -> null;
    // non-finite durations (1e309 parsed as Infinity) -> null.
    const rawJson = `{
      "version": 3,
      "updated_at": ${maxSafeSec},
      "api_requests": { "a": ${Number.MAX_SAFE_INTEGER}, "b": 1 },
      "limits": { "bair": { "slots": 4, "timeout": 1e309 } },
      "history": {
        "bair": [
          { "at": 1e308, "running": 1, "queued": 0 },
          { "at": ${maxSafeSec + 1}, "running": 1, "queued": 0 },
          { "at": 1000, "running": 2, "queued": 1 }
        ]
      },
      "pools": {
        "bair": [
          {
            "host": "host-a",
            "measured_at": 1e308,
            "last_successful_poll": ${maxSafeSec + 1},
            "installed_config": { "overflow_after_seconds": 1e309 },
            "limits": { "max_job_minutes": 1e309, "overflow_after_seconds": 1e309 },
            "slot_holds": { "version": 1, "updated_at": 1e308, "holds": [{ "code": "x" }] }
          },
          {
            "host": "host-b",
            "slot_holds": { "version": 1e308, "updated_at": 1000, "holds": [] }
          },
          {
            "host": "host-c",
            "slot_holds": {
              "version": 1,
              "updated_at": 1000,
              "holds": [{ "code": "c", "cooldown_s": 1e309, "retry_s": 1e309 }]
            }
          }
        ]
      },
      "jobs": [
        { "id": 700000000001, "status": "in_progress", "since": 1e308, "estimate": 1e309 }
      ],
      "recent": [
        { "id": 700000000002, "conclusion": "success", "finished": 1e308, "duration": 1e309 }
      ]
    }`;

    const snap = parseOk(rawJson);
    expect(snap.updatedAtMs).toBe(maxSafeSec * 1000);
    expect(snap.apiRequestsTotal).toBeNull();
    expect(snap.limits!.bair!.timeoutSec).toBeNull();
    expect(snap.history!.bair!.points).toHaveLength(1);
    expect(snap.history!.bair!.total).toBe(1);
    expect(snap.droppedRows).toBe(2); // 2 overflowed history rows dropped
    const [a, b, c] = snap.pools!.bair!.items;
    expect(a).toMatchObject({
      measuredAtMs: null,
      lastSuccessfulPollAtMs: null,
      installedConfig: { overflowAfterSec: null },
      limits: { maxJobMinutes: null, overflowAfterSec: null },
      slotHolds: { status: "malformed" },
    });
    expect(b!.slotHolds.status).toBe("malformed");
    expect(c!.slotHolds.holds.items[0]).toMatchObject({ cooldownSec: null, retrySec: null });
    expect(snap.jobs!.items[0]).toMatchObject({ sinceMs: null, estimateSec: null });
    expect(snap.recent!.items[0]).toMatchObject({ finishedAtMs: null, durationSec: null });

    expect(() =>
      encodeFeed({
        type: "ci",
        ci: {
          state: "ok",
          staleCause: null,
          receivedVersion: null,
          expectedVersion: null,
          snapshot: snap,
          lastGoodAtMs: 1_000_000,
        },
      }),
    ).not.toThrow();
  });

  it("D-1: enforces identifier rules on keys/fields and redacts private paths, URLs, and 32+ hex in free text while preserving g3/some-name and a/b", () => {
    const hex40 = "0123456789abcdef0123456789abcdef01234567";
    const hex32 = "abcdef0123456789abcdef0123456789";
    const snap = parseOk({
      version: 3,
      updated_at: 1000,
      limits: {
        "/tmp/private-limit": { slots: 2, timeout: 60 },
        [hex40]: { slots: 2, timeout: 60 },
        "bad key": { slots: 2, timeout: 60 },
        bair: { slots: 4, timeout: 1800 },
      },
      history: {
        "/etc/private-pool": [{ at: 1000, running: 1, queued: 0 }],
        bair: [
          {
            at: 1000,
            running: 2,
            queued: 1,
            hosts: {
              "/var/private-host": { running: 1, queued: 0 },
              [hex32]: { running: 1, queued: 0 },
              "host-a": { running: 2, queued: 1 },
            },
          },
        ],
      },
      pools: {
        linux: [
          { unit: "/tmp/bad-unit", state: "idle" },
          { unit: "runner-1", state: "bad state" },
        ],
        bair: [
          { host: "/tmp/bad-host" },
          { host: hex40 },
          {
            host: "host-a",
            unit: "bad/unit",
            state: hex32,
            overflow_mode: "has space",
            g3_overflow_reason: "/var/secret",
            hold_reason: `cannot stat /tmp/private-hold or ~/secret/key or C:\\Users\\acct\\key and file:///etc/secret https://example.invalid/token ${hex40}`,
            slot_holds: {
              version: 1,
              updated_at: 1000,
              scope: "host",
              holds: [
                { code: "bad/code", detail: "dropped" },
                { code: hex32, detail: "dropped" },
                {
                  code: "cooldown_ok",
                  detail: `cannot open /tmp/private-detail for a/b on g3/some-name ref ${hex32}`,
                },
              ],
            },
          },
        ],
      },
      jobs: [
        {
          id: 700000000001,
          status: "in_progress",
          pool: "bad/pool",
          runner: "/usr/bin/runner",
          bair_host: hex40,
          workflow: "CI a/b from https://internal.invalid/wf",
          name: `build /tmp/work ${hex32}`,
          branch: "g3/some-name",
        },
        { id: 700000000002, status: "bad/status", name: "dropped" },
      ],
      recent: [
        {
          id: 700000000003,
          conclusion: "success",
          workflow: "deploy a/b",
          name: "check ~/dir/file",
          branch: "g3/some-name",
        },
        { id: 700000000004, conclusion: "bad conclusion", name: "dropped" },
      ],
    });

    const encoded = encodeFeed({
      type: "ci",
      ci: {
        state: "ok",
        staleCause: null,
        receivedVersion: null,
        expectedVersion: null,
        snapshot: snap,
        lastGoodAtMs: 1_000_000,
      },
    });
    const wire = JSON.stringify(encoded);
    for (const leaked of [
      "/tmp/private-limit",
      "/etc/private-pool",
      "/var/private-host",
      "/tmp/private-hold",
      "/tmp/private-detail",
      "~/secret/key",
      "C:\\\\Users\\\\acct\\\\key",
      "file:///etc/secret",
      "https://example.invalid/token",
      "https://internal.invalid/wf",
      "/tmp/work",
      "~/dir/file",
      "/usr/bin/runner",
      hex40,
      hex32,
    ]) {
      expect(wire).not.toContain(leaked);
    }

    expect(Object.keys(snap.limits!)).toEqual(["bair"]);
    expect(Object.keys(snap.history!)).toEqual(["bair"]);
    expect(Object.keys(snap.history!.bair!.points[0]!.hosts!)).toEqual(["host-a"]);
    expect(snap.pools!.linux!.items).toEqual([{ unit: "runner-1", state: null, vms: null }]);
    const host = snap.pools!.bair!.items[0]!;
    expect(host).toMatchObject({
      host: "host-a",
      unit: null,
      state: null,
      overflowMode: null,
      g3OverflowReason: null,
    });
    expect(host.holdReason).toBe(
      "cannot stat [removed] or [removed] or [removed] and [removed] [removed] [removed]",
    );
    expect(host.slotHolds.holds.items).toEqual([
      {
        code: "cooldown_ok",
        slots: null,
        repo: null,
        jobId: null,
        detail: "cannot open [removed] for a/b on g3/some-name ref [removed]",
        cooldownSec: null,
        retrySec: null,
      },
    ]);
    expect(snap.jobs!.items).toEqual([
      {
        jobId: "700000000001",
        repo: null,
        workflow: "CI a/b from [removed]",
        name: "build [removed] [removed]",
        pr: null,
        branch: "g3/some-name",
        pool: null,
        runner: "[removed]",
        status: "in_progress",
        sinceMs: null,
        estimateSec: null,
        bairHost: null,
      },
    ]);
    expect(snap.recent!.items).toEqual([
      {
        jobId: "700000000003",
        repo: null,
        workflow: "deploy a/b",
        name: "check [removed]",
        pr: null,
        branch: "g3/some-name",
        conclusion: "success",
        finishedAtMs: null,
        durationSec: null,
      },
    ]);
    // Dropped: limits(3) + history(1) + history.hosts(2) + linux(1) + bair(2) + holds(2) + jobs(1) + recent(1) = 13
    expect(snap.droppedRows).toBe(13);
  });

  it("D-3: never widens damaged scope or repo to host coverage", () => {
    const snap = parseOk({
      version: 3,
      updated_at: 1000,
      pools: {
        bair: [
          {
            host: "h-bad-repo",
            slot_holds: {
              version: 1,
              updated_at: 1000,
              repo: "test-owner/",
              active_slots: 1,
              max_slots: 2,
              holds: [],
            },
          },
          {
            host: "h-ctrl-scope",
            slot_holds: {
              version: 1,
              updated_at: 1000,
              scope: "h\u0000ost",
              active_slots: 1,
              max_slots: 2,
              holds: [],
            },
          },
          {
            host: "h-bad-scope",
            slot_holds: {
              version: 1,
              updated_at: 1000,
              scope: "bad/scope",
              active_slots: 1,
              max_slots: 2,
              holds: [],
            },
          },
          {
            host: "h-bad-both",
            slot_holds: {
              version: 1,
              updated_at: 1000,
              scope: 42,
              repo: "test-owner/",
              active_slots: 1,
              max_slots: 2,
              holds: [],
            },
          },
          {
            host: "h-clean-fallback",
            slot_holds: {
              version: 1,
              updated_at: 1000,
              scope: null,
              repo: null,
              active_slots: 1,
              max_slots: 2,
              holds: [],
            },
          },
        ],
      },
    });
    encodeFeed({
      type: "ci",
      ci: {
        state: "ok",
        staleCause: null,
        receivedVersion: null,
        expectedVersion: null,
        snapshot: snap,
        lastGoodAtMs: 1_000_000,
      },
    });
    const byHost = Object.fromEntries(snap.pools!.bair!.items.map((h) => [h.host, h.slotHolds]));
    expect(byHost["h-bad-repo"]).toMatchObject({
      status: "no_reason",
      coverage: "partial",
      repo: null,
    });
    expect(byHost["h-ctrl-scope"]).toMatchObject({
      status: "no_reason",
      coverage: "unknown",
      scope: null,
    });
    expect(byHost["h-bad-scope"]).toMatchObject({
      status: "no_reason",
      coverage: "unknown",
      scope: null,
    });
    expect(byHost["h-bad-both"]).toMatchObject({
      status: "no_reason",
      coverage: "partial",
      scope: null,
      repo: null,
    });
    expect(byHost["h-clean-fallback"]).toMatchObject({
      status: "no_reason",
      coverage: "host",
      scope: null,
      repo: null,
    });
  });

  it("D-4: bounds finite durations and limits at 10 years in their own unit", () => {
    const maxSec = 10 * 365 * 24 * 60 * 60;
    const maxMin = 10 * 365 * 24 * 60;
    const snap = parseOk({
      version: 3,
      updated_at: 1000,
      limits: {
        okPool: { slots: 4, timeout: maxSec },
        overPool: { slots: 4, timeout: maxSec + 1 },
      },
      pools: {
        bair: [
          {
            host: "h-bound",
            installed_config: { overflow_after_seconds: maxSec },
            limits: { overflow_after_seconds: 1e308, max_job_minutes: 1e308 },
            slot_holds: {
              version: 1,
              updated_at: 1000,
              holds: [
                { code: "at_max", cooldown_s: maxSec, retry_s: maxSec },
                { code: "over_max", cooldown_s: maxSec + 1, retry_s: 1e308 },
              ],
            },
          },
          {
            host: "h-min-ok",
            limits: { max_job_minutes: maxMin },
          },
          {
            host: "h-min-over",
            limits: { max_job_minutes: maxMin + 1 },
          },
        ],
      },
      jobs: [
        { id: 700000000010, status: "in_progress", estimate: maxSec },
        { id: 700000000011, status: "in_progress", estimate: 1e308 },
      ],
      recent: [
        { id: 700000000012, conclusion: "success", duration: maxSec },
        { id: 700000000013, conclusion: "success", duration: 1e308 },
      ],
    });
    encodeFeed({
      type: "ci",
      ci: {
        state: "ok",
        staleCause: null,
        receivedVersion: null,
        expectedVersion: null,
        snapshot: snap,
        lastGoodAtMs: 1_000_000,
      },
    });
    expect(snap.limits!.okPool!.timeoutSec).toBe(maxSec);
    expect(snap.limits!.overPool!.timeoutSec).toBeNull();
    const [bound, minOk, minOver] = snap.pools!.bair!.items;
    expect(bound!.installedConfig!.overflowAfterSec).toBe(maxSec);
    expect(bound!.limits!.overflowAfterSec).toBeNull();
    expect(bound!.limits!.maxJobMinutes).toBeNull();
    expect(bound!.effectiveLimits.overflowAfterSec).toEqual({
      value: maxSec,
      source: "installed_config",
    });
    expect(bound!.slotHolds.holds.items[0]).toMatchObject({
      cooldownSec: maxSec,
      retrySec: maxSec,
    });
    expect(bound!.slotHolds.holds.items[1]).toMatchObject({
      cooldownSec: null,
      retrySec: null,
    });
    expect(minOk!.limits!.maxJobMinutes).toBe(maxMin);
    expect(minOver!.limits!.maxJobMinutes).toBeNull();
    expect(snap.jobs!.items[0]!.estimateSec).toBe(maxSec);
    expect(snap.jobs!.items[1]!.estimateSec).toBeNull();
    expect(snap.recent!.items[0]!.durationSec).toBe(maxSec);
    expect(snap.recent!.items[1]!.durationSec).toBeNull();
  });

  it("D-5: drops and counts over-long record keys and cleaned key collisions without overwriting", () => {
    const prefix86 = `${"a".repeat(60)}.${"b".repeat(25)}`;
    const snap = parseOk({
      version: 3,
      updated_at: 1000,
      limits: {
        ["p".repeat(41)]: { slots: 9, timeout: 60 },
        bair: { slots: 4, timeout: 60 },
        "bair\u0000": { slots: 99, timeout: 99 },
      },
      history: {
        ["h".repeat(41)]: [{ at: 1000, running: 1, queued: 0 }],
        bair: [
          {
            at: 1000,
            running: 2,
            queued: 1,
            hosts: {
              [`${prefix86}.one`]: { running: 3, queued: 0 },
              [`${prefix86}.two`]: { running: 5, queued: 0 },
              "host-a": { running: 3, queued: 1 },
              "host-a\u0007": { running: 9, queued: 9 },
            },
          },
        ],
        "bair\r": [{ at: 1000, running: 9, queued: 9 }],
      },
    });
    encodeFeed({
      type: "ci",
      ci: {
        state: "ok",
        staleCause: null,
        receivedVersion: null,
        expectedVersion: null,
        snapshot: snap,
        lastGoodAtMs: 1_000_000,
      },
    });
    expect(snap.limits).toEqual({ bair: { slots: 4, timeoutSec: 60 } });
    expect(Object.keys(snap.history!)).toEqual(["bair"]);
    expect(snap.history!.bair!.points[0]!.hosts).toEqual({ "host-a": { running: 3, queued: 1 } });
    // Dropped: limits(over-long + collision = 2) + history(over-long + collision = 2) + hosts(2 over-long + 1 collision = 3) = 7
    expect(snap.droppedRows).toBe(7);
  });

  it("D-1 (round 2): redacts backtick/bracket/punct-quoted paths and rejects identifiers containing 32+ hex", () => {
    const hex32 = "abcdef0123456789abcdef0123456789";
    const prefixedHex = `sha256:${hex32}`;
    const snap = parseOk({
      version: 3,
      updated_at: 1000,
      limits: {
        [prefixedHex]: { slots: 2, timeout: 60 },
        bair: { slots: 4, timeout: 60 },
      },
      pools: {
        bair: [
          { host: `host-${hex32}` },
          {
            host: "host-a",
            g3_overflow_reason: `reason_${hex32}_end`,
            hold_reason:
              "failed on `/var/private-quoted/key` and 'C:/Users/bob/key' and <\\\\srv\\share\\secret> and |~/priv/id| and ;file:/etc/secret",
            slot_holds: {
              version: 1,
              updated_at: 1000,
              scope: "host",
              holds: [
                { code: `hold_${hex32}`, detail: "dropped" },
                {
                  code: "cooldown",
                  detail: `cannot open \`/var/private-quoted/key\` for token=${hex32} or prefix_${hex32}_sfx`,
                },
              ],
            },
          },
        ],
      },
    });
    const encoded = encodeFeed({
      type: "ci",
      ci: {
        state: "ok",
        staleCause: null,
        receivedVersion: null,
        expectedVersion: null,
        snapshot: snap,
        lastGoodAtMs: 1_000_000,
      },
    });
    const wire = JSON.stringify(encoded);
    for (const leaked of [
      prefixedHex,
      hex32,
      "/var/private-quoted/key",
      "C:/Users/bob/key",
      "\\\\srv\\share\\secret",
      "~/priv/id",
      "file:/etc/secret",
    ]) {
      expect(wire).not.toContain(leaked);
    }
    expect(Object.keys(snap.limits!)).toEqual(["bair"]);
    const host = snap.pools!.bair!.items[0]!;
    expect(host.host).toBe("host-a");
    expect(host.g3OverflowReason).toBeNull();
    expect(host.holdReason).toBe(
      "failed on `[removed] and '[removed] and <[removed] and |[removed] and ;[removed]",
    );
    expect(host.slotHolds.holds.items).toEqual([
      {
        code: "cooldown",
        slots: null,
        repo: null,
        jobId: null,
        detail: "cannot open `[removed] for token=[removed] or prefix_[removed]_sfx",
        cooldownSec: null,
        retrySec: null,
      },
    ]);
    // Dropped: limits(1) + bair(1) + holds(1) = 3
    expect(snap.droppedRows).toBe(3);
  });

  it("F-6: parses 128k-char adversarial fields and a near-2 MiB multi-job snapshot in linear time without partial leaks", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["z", "z".repeat(128_000)],
      ["/", "/".repeat(128_000)],
      [":", ":".repeat(128_000)],
      ["a:", "a:".repeat(64_000)],
      ["hex", "abcdef01".repeat(16_000)],
    ];
    for (const [, text] of cases) {
      const payload = enc({
        version: 3,
        updated_at: 1000,
        jobs: [{ id: 700000000100, status: "in_progress", name: text }],
      });
      const res = parseCiSnapshot(payload);
      expect(res.kind).toBe("ok");
      if (res.kind === "ok") {
        encodeFeed({
          type: "ci",
          ci: {
            state: "ok",
            staleCause: null,
            receivedVersion: null,
            expectedVersion: null,
            snapshot: res.snapshot,
            lastGoodAtMs: 1_000_000,
          },
        });
      }
    }

    // Near-2 MiB snapshot with many 128k-char jobs.
    const bigPayload = enc({
      version: 3,
      updated_at: 1000,
      jobs: Array.from({ length: 14 }, (_, i) => ({
        id: 700000000200 + i,
        status: "in_progress",
        name: cases[i % cases.length]![1],
      })),
    });
    expect(bigPayload.byteLength).toBeGreaterThan(1_700_000);
    expect(bigPayload.byteLength).toBeLessThan(2 * 1024 * 1024);
    const bigRes = parseCiSnapshot(bigPayload);
    expect(bigRes.kind).toBe("ok");

    // Cut partial word at raw cap cannot leak half a path/key; output cap never splits [removed].
    const cutSnap = parseOk({
      version: 3,
      updated_at: 1000,
      jobs: [
        {
          id: 700000000301,
          status: "in_progress",
          name: `prefix ${"w ".repeat(235)}/tmp/secret/very-long-private-path-tail`,
        },
        {
          id: 700000000302,
          status: "in_progress",
          name: `${"a ".repeat(58)}/tmp/secret`,
        },
      ],
    });
    const wire = JSON.stringify(
      encodeFeed({
        type: "ci",
        ci: {
          state: "ok",
          staleCause: null,
          receivedVersion: null,
          expectedVersion: null,
          snapshot: cutSnap,
          lastGoodAtMs: 1_000_000,
        },
      }),
    );
    expect(wire).not.toContain("/tmp/secret");
    expect(cutSnap.jobs!.items[1]!.name).not.toContain("[rem");
    expect(cutSnap.jobs!.items[1]!.name!.length).toBeLessThanOrEqual(120);
  });

  it("F-7: accepts systemd \\xNN escapes for unit fields only and treats job runner as redacted free text", () => {
    const escapedUnit = "runner@linux\\x2d01.service";
    const escapedBairUnit = "bair@host\\x2d01.service";
    const hex32 = "abcdef0123456789abcdef0123456789";
    const snap = parseOk({
      version: 3,
      updated_at: 1000,
      pools: {
        linux: [
          { unit: escapedUnit, state: "idle", vms: 1 },
          { unit: "runner-plain.service", state: "busy", vms: 2 },
          { unit: "C:\\Users\\bad", state: "idle" },
          { unit: "bad\\xZZ.service", state: "idle" },
          { unit: `runner@${hex32}.service`, state: "idle" },
          { unit: "bad unit", state: "idle" },
        ],
        bair: [{ host: "host-a", unit: escapedBairUnit }, { host: "host\\x2dbad" }],
      },
      jobs: [
        {
          id: 700000000401,
          status: "in_progress",
          name: "build",
          runner: "Linux Runner 01",
        },
        {
          id: 700000000402,
          status: "in_progress",
          name: "test",
          runner: "Runner at /tmp/priv-runner",
        },
      ],
    });
    encodeFeed({
      type: "ci",
      ci: {
        state: "ok",
        staleCause: null,
        receivedVersion: null,
        expectedVersion: null,
        snapshot: snap,
        lastGoodAtMs: 1_000_000,
      },
    });
    expect(snap.pools!.linux!.items).toEqual([
      { unit: escapedUnit, state: "idle", vms: 1 },
      { unit: "runner-plain.service", state: "busy", vms: 2 },
    ]);
    expect(snap.pools!.linux!.total).toBe(2);
    expect(snap.pools!.bair!.items.map((h) => ({ host: h.host, unit: h.unit }))).toEqual([
      { host: "host-a", unit: escapedBairUnit },
    ]);
    expect(snap.jobs!.items.map((j) => j.runner)).toEqual([
      "Linux Runner 01",
      "Runner at [removed]",
    ]);
    // Dropped: 4 bad linux units + 1 bad bair host (escapes not allowed on host) = 5
    expect(snap.droppedRows).toBe(5);
  });

  it("F-8: preserves profile:linux-x64 and ordinary slash/colon near-miss text unchanged", () => {
    const snap = parseOk({
      version: 3,
      updated_at: 1000,
      pools: {
        bair: [
          {
            host: "host-a",
            hold_reason: "waiting for profile:linux-x64 and/or I/O 10/12",
            slot_holds: {
              version: 1,
              updated_at: 1000,
              scope: "host",
              holds: [
                {
                  code: "cooldown",
                  detail: "waiting for profile:linux-x64 before retry on owner/some.repo",
                },
              ],
            },
          },
        ],
      },
      jobs: [
        {
          id: 700000000501,
          status: "in_progress",
          workflow: "CI a/b I/O",
          name: "build profile:linux-x64 10/12 and/or owner/some.repo",
          branch: "feature/release-1.2",
        },
      ],
    });
    encodeFeed({
      type: "ci",
      ci: {
        state: "ok",
        staleCause: null,
        receivedVersion: null,
        expectedVersion: null,
        snapshot: snap,
        lastGoodAtMs: 1_000_000,
      },
    });
    const host = snap.pools!.bair!.items[0]!;
    expect(host.holdReason).toBe("waiting for profile:linux-x64 and/or I/O 10/12");
    expect(host.slotHolds.holds.items[0]!.detail).toBe(
      "waiting for profile:linux-x64 before retry on owner/some.repo",
    );
    expect(snap.jobs!.items[0]).toMatchObject({
      workflow: "CI a/b I/O",
      name: "build profile:linux-x64 10/12 and/or owner/some.repo",
      branch: "feature/release-1.2",
    });
  });
});
