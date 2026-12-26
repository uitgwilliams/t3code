import type { HostMonitorSample } from "@t3tools/contracts/monitors";
import { useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { Fragment, useState } from "react";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatBytes, formatFixed } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  changeProcessSort,
  defaultProcessSort,
  formatReading,
  sortProcesses,
} from "./machineDetail.logic";

export function MonitorProcesses({ processes }: { processes: HostMonitorSample["processes"] }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [sort, setSort] = useState(defaultProcessSort);
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
  const rows = processes === null ? [] : sortProcesses(processes, sort, collator);
  const columns = [
    { key: "name", label: gt({ context: "process name" })`Name`, collapse: false },
    { key: "pid", label: gt`PID`, collapse: true },
    { key: "user", label: gt({ context: "process owner" })`User`, collapse: true },
    { key: "threads", label: gt({ context: "operating system threads" })`Threads`, collapse: true },
    { key: "cpuPercent", label: gt`CPU`, collapse: false },
    { key: "rssBytes", label: gt`Memory`, collapse: false },
  ] as const;

  const DirectionIcon = sort.descending ? ArrowDownIcon : ArrowUpIcon;
  const missing = gt`Not available`;
  const sortLabel = gt`Sort processes`;
  return (
    <section className="min-w-0 rounded-xl border bg-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{gt`Processes`}</h3>
        {rows.length > 0 && (
          <div className="flex items-center gap-1 @min-[431px]:hidden">
            <Select
              value={sort.key}
              onValueChange={(key) => {
                if (key !== null && key !== sort.key) setSort(changeProcessSort(sort, key));
              }}
              items={columns.map(({ key, label }) => ({ value: key, label }))}
            >
              <SelectTrigger aria-label={sortLabel} size="compact">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {columns.map(({ key, label }) => (
                  <SelectItem key={key} value={key}>
                    {label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => setSort(changeProcessSort(sort, sort.key))}
              aria-label={sort.descending ? gt`Sort ascending` : gt`Sort descending`}
            >
              <DirectionIcon />
            </Button>
          </div>
        )}
      </div>
      {rows.length === 0 ? (
        <p className="mt-2 text-xs text-muted-foreground">
          {processes === null ? missing : gt`No processes reported.`}
        </p>
      ) : (
        <>
          <table
            aria-label={gt`Processes`}
            className="mt-2 w-full table-fixed text-xs tabular-nums"
          >
            <thead>
              <tr>
                {columns.map(({ key, label, collapse }) => (
                  <th
                    key={key}
                    scope="col"
                    className={cn(
                      "text-start",
                      key === "name" ? "w-[34%]" : "w-[13%] @max-[431px]:w-[24%]",
                      collapse && "@max-[431px]:hidden",
                    )}
                    aria-sort={
                      sort.key === key ? (sort.descending ? "descending" : "ascending") : undefined
                    }
                  >
                    <span className="font-medium @min-[431px]:hidden">{label}</span>
                    <div className="hidden @min-[431px]:block">
                      <Button
                        variant="ghost"
                        size="xs"
                        className="w-full min-w-0 justify-start"
                        aria-label={label}
                        title={label}
                        onClick={() => setSort(changeProcessSort(sort, key))}
                      >
                        <span className="min-w-0 truncate">{label}</span>
                        {sort.key === key && <DirectionIcon />}
                      </Button>
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((process) => {
                const { pid, name, user, threads, cpuPercent, rssBytes } = process;
                const details = gt`PID ${{ pid }} · ${{ user: user ?? missing }} · Threads: ${{ threads: threads ?? missing }}`;
                return (
                  <Fragment key={pid}>
                    <tr className="border-t">
                      <th scope="row" className="py-1 pe-2 text-start font-medium">
                        <span className="block truncate">{name}</span>
                      </th>
                      <td className="truncate pe-2 @max-[431px]:hidden">{pid}</td>
                      <td className="truncate pe-2 @max-[431px]:hidden">{user ?? missing}</td>
                      <td className="truncate pe-2 @max-[431px]:hidden">{threads ?? missing}</td>
                      <td className="truncate pe-2">
                        {formatReading(cpuPercent, (n) => `${formatFixed(n, 1)}%`) ?? missing}
                      </td>
                      <td className="truncate">
                        {formatReading(rssBytes, formatBytes) ?? missing}
                      </td>
                    </tr>
                    <tr className="@min-[431px]:hidden">
                      <td colSpan={3} className="truncate pb-1 text-2xs text-muted-foreground">
                        {details}
                      </td>
                    </tr>
                  </Fragment>
                );
              })}
            </tbody>
          </table>
          <p className="mt-2 text-2xs text-muted-foreground">{gt`100% CPU is one full logical core.`}</p>
        </>
      )}
    </section>
  );
}
