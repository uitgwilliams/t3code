// @effect-diagnostics-next-line nodeBuiltinImport:off -- execFile bounds SSH output, honours cancellation and kills timed-out probes.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- native sampler reads statfs alongside procfs and host snapshots.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodeUtil from "node:util";
import { MonitorQueue, type MonitorHost, type MonitorReading } from "@t3tools/contracts";
import { parseSshConfigLine } from "@t3tools/ssh/config";
import * as Schema from "effect/Schema";

// Only explicit entries in the server's main config are monitor destinations.
export function sshAliases(config: string) {
  const aliases = new Set<string>();
  for (const line of config.split(/\r?\n/)) {
    const entry = parseSshConfigLine(line);
    if (entry?.directive !== "host") continue;
    for (const field of entry.args ?? []) {
      if (/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(field)) aliases.add(field);
    }
  }
  return [...aliases];
}

export function assertAliases(
  hosts: ReadonlyArray<{ alias: string | null }>,
  aliases: readonly string[],
) {
  if (
    hosts.some(({ alias }) => alias !== null && !aliases.includes(alias)) ||
    new Set(hosts.map((h) => h.alias)).size !== hosts.length
  )
    throw new Error("Invalid monitor host selection");
}

const decodeQueue = Schema.decodeUnknownSync(MonitorQueue);

export async function readQueue(file: string) {
  try {
    const raw = JSON.parse(await NodeFSP.readFile(file, "utf8"));
    if (raw.version !== 3) return null;
    const data = decodeQueue(raw);
    return {
      ...data,
      jobs: [...data.jobs].sort(
        (a, b) =>
          Number(b.status === "in_progress") - Number(a.status === "in_progress") ||
          a.since - b.since,
      ),
    };
  } catch {
    return null;
  }
}

export function cpuDelta(before: readonly number[] | undefined, total: number, idle: number) {
  if (!before || total <= before[0]! || idle < before[1]!) return null;
  return Math.max(
    0,
    Math.min(100, Math.round(100 * (1 - (idle - before[1]!) / (total - before[0]!)))),
  );
}

const probe = `export LC_ALL=C
case "$(uname -s)" in
Linux)
  awk '/^cpu / {for(i=2;i<=9;i++) t+=$i; printf "Linux %.0f %.0f\\n", t, $5+$6}' /proc/stat
  awk '/^MemTotal:/ {t=$2} /^MemAvailable:/ {a=$2} END {print t*1024,(t-a)*1024}' /proc/meminfo
  cut -d' ' -f1 /proc/uptime ;;
Darwin)
  top -l 2 -s 1 -n 0 | awk '/CPU usage/ {idle=$(NF-1)} END {print "macOS", 0, 100-idle}'
  t=$(sysctl -n hw.memsize)
  vm_stat | awk -v t="$t" 'NR==1 {p=$8+0} /^Pages (free|inactive|speculative):/ {a+=$NF+0} END {print t,t-a*p}'
  b=$(sysctl -n kern.boottime | cut -d= -f2 | cut -d, -f1)
  echo $(( $(date +%s) - b )) ;;
*) exit 1 ;;
esac
df -Pk / | awk 'END {print $2*1024,$4*1024}'`;

const run = NodeUtil.promisify(NodeChildProcess.execFile);
type Raw = Omit<MonitorReading, "cpu"> & { total: number; idle: number; cpu?: number };
export async function sampleHost(
  alias: string | null,
  allowed: readonly string[],
  signal: AbortSignal,
): Promise<Raw> {
  assertAliases([{ alias }], allowed);
  if (alias === null) {
    const cpus = NodeOS.cpus();
    const disk = await NodeFSP.statfs("/");
    const memory =
      NodeOS.type() === "Linux"
        ? await NodeFSP.readFile("/proc/meminfo", "utf8").catch(() => "")
        : "";
    const availableKiB = /^MemAvailable:\s+(\d+) kB$/m.exec(memory)?.[1];
    const availableMemory = availableKiB ? Number(availableKiB) * 1024 : NodeOS.freemem();
    const total = cpus.reduce(
      (sum, c) => sum + Object.values(c.times).reduce((a, b) => a + b, 0),
      0,
    );
    return {
      os: NodeOS.type() === "Darwin" ? "macOS" : NodeOS.type(),
      total,
      idle: cpus.reduce((s, c) => s + c.times.idle, 0),
      uptime: NodeOS.uptime(),
      memUsed: NodeOS.totalmem() - availableMemory,
      memTotal: NodeOS.totalmem(),
      diskFree: disk.bavail * disk.bsize,
      diskTotal: disk.blocks * disk.bsize,
    };
  }
  const command = "sh -c '" + probe.replaceAll("'", "'\\''") + "'";
  const { stdout } = await run(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", alias, command],
    { signal, timeout: 8000, maxBuffer: 16384 },
  );
  const [platform, ...fields] = stdout.trim().split(/\s+/);
  const nums = fields.map(Number);
  if (
    (platform !== "Linux" && platform !== "macOS") ||
    nums.length !== 7 ||
    nums.some((n) => !Number.isFinite(n) || n < 0)
  )
    throw new Error("Invalid host reading");
  const [total, idle, memTotal, memUsed, uptime, diskTotal, diskFree] = nums as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  return {
    os: platform,
    total,
    idle,
    memTotal,
    memUsed,
    uptime,
    diskTotal,
    diskFree,
    ...(platform === "macOS" ? { cpu: Math.round(idle) } : {}),
  };
}

export function nextHost(
  choice: Pick<MonitorHost, "name" | "alias">,
  previous: MonitorHost | undefined,
  reading: MonitorReading | null,
  now: number,
): MonitorHost {
  const history = (previous?.history ?? []).filter(([at]) => at > now - 900);
  if (reading?.cpu != null) history.push([now, reading.cpu]);
  return {
    ...choice,
    online: reading !== null,
    lastSeen: reading ? now : (previous?.lastSeen ?? null),
    reading: reading ?? previous?.reading ?? null,
    history: history.slice(-180),
  };
}
