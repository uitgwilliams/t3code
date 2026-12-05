// @effect-diagnostics nodeBuiltinImport:off -- native sampler fixtures use a private temporary directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import {
  assertAliases,
  cpuDelta,
  nextHost,
  readQueue,
  sampleHost,
  sshAliases,
} from "./sampling.ts";

it("accepts literal Host aliases and ignores includes, wildcards and unsafe names", () => {
  const valid = sshAliases(
    'Host first second\nHost *.internal ?bad\nInclude machines/*.conf\nhOst=third # note\nHost fake#suffix\nHost "fourth"\nHost "bad with spaces"\nHost first\n  HostName internal',
  );
  expect(valid).toEqual(["first", "second", "third", "fourth"]);
  for (const alias of ["missing", "first -o ProxyCommand=no", "-o", "with"]) {
    expect(() => assertAliases([{ alias }], valid)).toThrow();
  }
});
it("rechecks membership before starting a remote probe", async () => {
  await expect(sampleHost("first", [], new AbortController().signal)).rejects.toThrow();
});
it("reads active v3 jobs in queue order and tolerates missing and old snapshots", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "monitor-"));
  const file = NodePath.join(dir, "snapshot");
  try {
    expect(await readQueue(file)).toBeNull();
    await NodeFSP.writeFile(file, '{"version":2,"jobs":[]}');
    expect(await readQueue(file)).toBeNull();
    const job = {
      id: 1,
      repo: "org/repo",
      branch: "main",
      pr: null,
      workflow: "ci",
      name: "test",
      status: "queued",
      since: 10,
      estimate: null,
    };
    await NodeFSP.writeFile(
      file,
      JSON.stringify({
        version: 3,
        updated_at: 40,
        jobs: [job, { ...job, since: 5 }, { ...job, status: "in_progress", since: 20 }],
      }),
    );
    expect((await readQueue(file))?.jobs.map((j) => j.since)).toEqual([20, 5, 10]);
  } finally {
    await NodeFSP.rm(dir, { recursive: true });
  }
});
it("calculates CPU over the sampling interval and handles counter resets", () => {
  expect(cpuDelta(undefined, 100, 50)).toBeNull();
  expect(cpuDelta([100, 50], 200, 80)).toBe(70);
  expect(cpuDelta([200, 80], 100, 50)).toBeNull();
});
it("retains last-seen metrics on failure and expires old history", () => {
  const choice = { name: "server", alias: null };
  const r = {
    cpu: 42,
    memTotal: 100,
    memUsed: 10,
    diskFree: 40,
    diskTotal: 80,
    uptime: 100,
    os: "Linux",
  };
  const online = nextHost(choice, undefined, r, 100);
  const offline = nextHost(choice, online, null, 120);
  expect(offline).toMatchObject({ reading: r, lastSeen: 100, online: false, history: [[100, 42]] });
  expect(nextHost(choice, offline, r, 1005)).toMatchObject({
    lastSeen: 1005,
    online: true,
    history: [[1005, 42]],
  });
});
