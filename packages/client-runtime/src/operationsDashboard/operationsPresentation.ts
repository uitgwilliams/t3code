import type {
  OperationsCoverageState,
  SourceFreshnessEntry,
} from "@t3tools/contracts/operations/common";

const easternFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  calendar: "gregory",
  numberingSystem: "latn",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZoneName: "shortOffset",
});

export function operationsEasternTimeParts(value: string | number | null) {
  const timestamp = typeof value === "string" ? Date.parse(value) : value;
  if (timestamp === null || !Number.isFinite(timestamp)) return null;
  const parts = new Map(
    easternFormatter.formatToParts(timestamp).map(({ type, value }) => [type, value]),
  );
  const offset = parts.get("timeZoneName");
  return {
    year: Number(parts.get("year")),
    month: Number(parts.get("month")),
    day: Number(parts.get("day")),
    hour: Number(parts.get("hour")),
    minute: Number(parts.get("minute")),
    second: Number(parts.get("second")),
    offsetMinutes: offset === "GMT-4" ? -240 : offset === "GMT-5" ? -300 : null,
  };
}

export function operationsFreshness(source: SourceFreshnessEntry, connected: boolean) {
  return {
    sourceId: source.sourceId,
    scopeKey: source.scopeKey,
    status: connected ? source.state : ("disconnected" as const),
    availability: source.availability,
    coverage: source.coverage,
    lastSuccessAt: source.lastSuccessAt,
    lastAttemptAt: source.lastAttemptAt,
  };
}

export function operationsCoveredCount(count: number | null, coverage: OperationsCoverageState) {
  return coverage === "not_covered" || coverage === "unavailable" ? null : count;
}
