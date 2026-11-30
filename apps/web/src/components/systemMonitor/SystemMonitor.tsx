import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, MonitorHost, MonitorFrame } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { Fragment } from "react";
import { usePrimaryEnvironment } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useNowSecond } from "../../hooks/useNowSecond";
import { formatBytes } from "../../lib/formatBytes";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { cpuColor, duration, progress } from "./presentation";

function MiniBar({ host }: { host: MonitorHost }) {
  const h = Math.max(2, (host.reading?.cpu ?? 0) * 0.15);
  return (
    <svg width="4" height="16" className="overflow-visible">
      <path d="M-1 15.5h6" stroke="var(--muted-foreground)" opacity=".35" />
      <rect
        x={host.online ? 0 : 0.5}
        y={15 - h}
        width={host.online ? 4 : 3}
        height={h}
        rx="1"
        fill={host.online ? cpuColor(host.reading?.cpu) : "none"}
        stroke={host.online ? "none" : "var(--muted-foreground)"}
      />
    </svg>
  );
}
function useFrame(environmentId: EnvironmentId, details: boolean) {
  return useAtomValue(serverEnvironment.monitorFrames({ environmentId, input: { details } }));
}
export function MonitorChip({ onOpen }: { onOpen: () => void }) {
  const env = usePrimaryEnvironment();
  return env?.serverConfig?.environment.capabilities.systemMonitor ? (
    <ConnectedChip environmentId={env.environmentId} onOpen={onOpen} />
  ) : null;
}
function ConnectedChip({
  environmentId,
  onOpen,
}: {
  environmentId: EnvironmentId;
  onOpen: () => void;
}) {
  const result = useFrame(environmentId, false);
  const data = result._tag === "Success" ? result.value : null;
  return data ? <FrameChip data={data} onOpen={onOpen} /> : null;
}
export function FrameChip({ data, onOpen }: { data: MonitorFrame; onOpen: () => void }) {
  const gt = useGT();
  const c = data.counts;
  return (
    <SharedTooltipTrigger
      side="top"
      label={
        <div className="grid grid-cols-[auto_auto_auto] items-center gap-x-2 gap-y-1 whitespace-nowrap text-xs">
          {data.hosts.map((h) => (
            <Fragment key={h.alias ?? ""}>
              <MiniBar host={h} />
              <b>{h.name}</b>
              <span>
                {h.online && h.reading
                  ? gt("CPU {cpu}% · mem {memory}% · {free} free", {
                      cpu: h.reading.cpu ?? "–",
                      memory: Math.round((100 * h.reading.memUsed) / h.reading.memTotal),
                      free: formatBytes(h.reading.diskFree),
                    })
                  : offline(h, data.updated, gt)}
              </span>
            </Fragment>
          ))}
          <div className="col-span-3 border-t pt-1">
            {data.queue ? (
              <>
                {gt("CI · {n} running", { n: c.running })} ·{" "}
                <span className="text-chart-4">{gt("{n} queued", { n: c.queued })}</span> ·{" "}
                <span className="text-destructive">{gt("{n} over time", { n: c.over })}</span>
              </>
            ) : (
              <T>CI queue unavailable</T>
            )}
          </div>
        </div>
      }
      render={
        <button
          type="button"
          className="ml-auto flex h-8 items-center gap-1 rounded px-1.5 text-xs tabular-nums hover:bg-secondary"
          onClick={onOpen}
          aria-label={gt("System monitor")}
        >
          <span className="flex gap-0.5">
            {data.hosts.map((h) => (
              <MiniBar key={h.alias ?? ""} host={h} />
            ))}
          </span>
          {data.queue ? c.running : "–"}
          <span className="text-muted-foreground">/</span>
          <span className="text-chart-4">{data.queue ? c.queued : "–"}</span>
        </button>
      }
    />
  );
}
function offline(h: MonitorHost, now: number, gt: ReturnType<typeof useGT>) {
  return h.lastSeen === null
    ? gt("Offline · never seen")
    : gt("Offline · last seen {age} ago", { age: duration(now - h.lastSeen) });
}
function Bar({ percent, color = "var(--muted-foreground)" }: { percent: number; color?: string }) {
  return (
    <div className="h-1.5 flex-1 overflow-hidden rounded bg-secondary">
      <div
        className="h-full rounded"
        style={{ width: Math.min(100, Math.max(0, percent)) + "%", backgroundColor: color }}
      />
    </div>
  );
}
function HostCard({ h, now }: { h: MonitorHost; now: number }) {
  const gt = useGT();
  const r = h.reading;
  const color = cpuColor(h.online ? r?.cpu : null);
  const pts = h.history.map(([at, cpu]) => [
    Math.max(0, 200 * (1 - (now - at) / 900)),
    40 - 0.4 * cpu,
  ]);
  const line = pts.map(([x, y], i) => (i ? "L" : "M") + x + " " + y).join(" ");
  return (
    <article
      className={"rounded-xl border bg-card px-3.5 py-3 text-xs " + (h.online ? "" : "opacity-55")}
    >
      <h3 className="flex items-center gap-2 font-semibold">
        <span
          className="size-1.5 rounded-full"
          style={{
            background: h.online && color === "var(--muted-foreground)" ? "var(--success)" : color,
          }}
        />
        {h.name}
      </h3>
      <p className="mb-2 text-muted-foreground">
        {h.online && r
          ? gt("{os} · up {days}d {hours}h", {
              os: r.os,
              days: Math.floor(r.uptime / 86400),
              hours: Math.floor(r.uptime / 3600) % 24,
            })
          : offline(h, now, gt)}
      </p>
      <div className="flex items-baseline justify-between">
        <T>CPU · 15 min</T>
        <b className="text-lg" style={{ color }}>
          {h.online && r?.cpu != null ? r.cpu + "%" : "–"}
        </b>
      </div>
      <svg className="my-1 h-10 w-full" viewBox="0 0 200 40" preserveAspectRatio="none">
        {pts.length > 0 && (
          <>
            <path
              d={line + " L" + pts.at(-1)![0] + " 40 L" + pts[0]![0] + " 40 Z"}
              fill={color}
              opacity=".15"
            />
            <path d={line} fill="none" stroke={color} vectorEffect="non-scaling-stroke" />
          </>
        )}
      </svg>
      <div className="mt-2 flex justify-between">
        <T>Memory</T>
        <span>
          {r ? (h.online ? formatBytes(r.memUsed) : "–") + " / " + formatBytes(r.memTotal) : "–"}
        </span>
      </div>
      <Bar
        percent={h.online && r ? (100 * r.memUsed) / r.memTotal : 0}
        color={cpuColor(h.online && r ? (100 * r.memUsed) / r.memTotal : null)}
      />
      <div className="mt-2 flex justify-between">
        <T>Disk free</T>
        <span>
          {r
            ? gt("{free} of {total}", {
                free: formatBytes(r.diskFree),
                total: formatBytes(r.diskTotal),
              })
            : "–"}
        </span>
      </div>
      <Bar percent={r ? 100 * (1 - r.diskFree / r.diskTotal) : 0} />
    </article>
  );
}
export function MonitorPanel() {
  const env = usePrimaryEnvironment();
  const gt = useGT();
  return (
    <AppRouteModal label={gt("System monitor")}>
      <div className="min-h-0 flex-1 overflow-auto p-5">
        {env?.serverConfig?.environment.capabilities.systemMonitor ? (
          <PanelContents environmentId={env.environmentId} />
        ) : (
          <T>System monitor unavailable</T>
        )}
      </div>
    </AppRouteModal>
  );
}
function PanelContents({ environmentId }: { environmentId: EnvironmentId }) {
  const result = useFrame(environmentId, true);
  const data = result._tag === "Success" ? result.value : null;
  const gt = useGT();
  const now = useNowSecond() / 1000;
  const c = data?.counts;
  return (
    <>
      <header className="mb-4 flex items-center gap-3">
        <h2 className="mr-auto font-semibold">
          <T>System monitor</T>
        </h2>
        {data && <small>{gt("Updated {age} ago", { age: duration(now - data.updated) })}</small>}
        <AppRouteModalClose />
      </header>
      {data && c ? (
        <>
          <h3 className="mb-2 text-xs uppercase text-muted-foreground">
            <T>Hosts</T>
          </h3>
          <div className="mb-5 grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-2.5">
            {data.hosts.map((h) => (
              <HostCard key={h.alias ?? ""} h={h} now={data.updated} />
            ))}
          </div>
          <div className="mb-2 flex justify-between">
            <h3 className="text-xs uppercase text-muted-foreground">
              <T>CI queue</T>
            </h3>
            {data.queue && (
              <small
                aria-label={gt("Updated {age} ago", { age: duration(now - data.queue.updated_at) })}
                className="rounded-full bg-secondary px-2"
              >
                {gt("{n} running · {m} queued", { n: c.running, m: c.queued })}
              </small>
            )}
          </div>
          {data.queue ? (
            <div className="overflow-auto">
              <table className="w-full text-left text-xs tabular-nums">
                <thead>
                  <tr className="border-b text-muted-foreground">
                    {[gt("Repository"), gt("PR"), gt("Elapsed"), gt("Progress")].map((k) => (
                      <th key={k} className="px-2 py-1">
                        {k}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.queue.jobs.map((j) => {
                    const queued = j.status !== "in_progress",
                      elapsed = Math.max(0, Math.floor(now - j.since)),
                      p = progress(elapsed, j.estimate);
                    return (
                      <tr
                        key={
                          j.id ?? JSON.stringify([j.repo, j.workflow, j.name, j.branch, j.since])
                        }
                        className="border-b"
                        aria-label={j.workflow + " · " + j.name}
                      >
                        <td className="px-2 py-2">{j.repo}</td>
                        <td>
                          {j.pr ? (
                            <a
                              className="underline"
                              href={"https://github.com/" + j.repo + "/pull/" + j.pr}
                              target="_blank"
                              rel="noreferrer"
                            >
                              #{j.pr}
                            </a>
                          ) : (
                            <span className="text-muted-foreground">{j.branch}</span>
                          )}
                        </td>
                        <td className={queued ? "text-chart-4" : ""}>{duration(elapsed)}</td>
                        <td>
                          {queued ? (
                            <span className="text-chart-4">
                              <T>queued</T>
                            </span>
                          ) : p ? (
                            <div
                              className={
                                "flex max-w-40 items-center gap-2 " +
                                (p.over ? "text-destructive" : "")
                              }
                            >
                              <Bar
                                percent={p.percent}
                                color={p.over ? "var(--destructive)" : "var(--success)"}
                              />
                              {p.label}
                            </div>
                          ) : (
                            "–"
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <T>CI queue unavailable</T>
          )}
          <p className="mt-2 text-xs text-muted-foreground">
            <T>Progress = elapsed ÷ last successful run of that job; over-time runs turn red.</T>
          </p>
        </>
      ) : result._tag === "Failure" ? (
        <T>System monitor unavailable</T>
      ) : result._tag === "Initial" ? (
        <T>Loading…</T>
      ) : (
        <Link to="/settings/system-monitor">
          <T>Enable System monitor in Settings</T>
        </Link>
      )}
    </>
  );
}
