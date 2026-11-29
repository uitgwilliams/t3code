import type { PullRequestCheck, PullRequestChecks, PullRequestDetail } from "@t3tools/contracts";

export function pullRequestCheckDisplayName(name: string): string {
  let cursor = 0;
  let marked = "";
  let start = name.indexOf("${{");
  while (start !== -1) {
    const end = name.indexOf("}}", start + 3);
    if (end === -1) break;
    marked += name.slice(cursor, start).replaceAll("\0", "\0l") + "\0p";
    cursor = end + 2;
    start = name.indexOf("${{", cursor);
  }
  if (cursor === 0) return name;

  marked += name.slice(cursor, start === -1 ? name.length : start).replaceAll("\0", "\0l");
  // Keep a marker until punctuation cleanup so literal empty groups survive.
  const cleaned = marked
    .replace(/\((?:[\s,]|\0p)*\)|\[(?:[\s,]|\0p)*\]/g, (group) =>
      group.includes("\0p") ? "\0p" : group,
    )
    .replace(/\s[/-](?:\s|\0p)*$/, (suffix) =>
      start === -1 && suffix.includes("\0p") ? "" : suffix,
    )
    .replace(/\0[lp]/g, (marker) => (marker === "\0p" ? "" : "\0"))
    .replace(/\s+/g, " ")
    .trim();
  const displayName =
    start === -1 ? cleaned : [cleaned, name.slice(start)].filter(Boolean).join(" ");
  return displayName || name;
}

export function resolvePullRequestDetailChecks(
  detail: PullRequestDetail | null,
  checks: PullRequestChecks | null,
  checksAreNewer: boolean,
): PullRequestDetail | null {
  if (detail === null || checks === null) return detail;
  const newer =
    detail.observedAt !== undefined && checks.observedAt !== undefined
      ? checks.observedAt >= detail.observedAt
      : checksAreNewer;
  if (!newer) return detail;
  // Older servers omit the count. Their check rows can still confirm that nothing needs approval.
  const workflowApprovalsRequired =
    checks.workflowApprovalsRequired ??
    (detail.workflowApprovalsRequired !== undefined &&
    !checks.checks.some((check) => check.status === "action-required")
      ? 0
      : detail.workflowApprovalsRequired);
  return {
    ...detail,
    state: detail.state === "merged" ? "merged" : checks.state,
    checks: checks.checks,
    ...(workflowApprovalsRequired === undefined ? {} : { workflowApprovalsRequired }),
  };
}

/** Checks still running are worth a tighter poll than a settled head. */
export function pullRequestChecksRefreshIntervalMs(
  checks: ReadonlyArray<PullRequestCheck>,
): number {
  return checks.length === 0 ||
    checks.some((check) => check.status === "pending" || check.status === "action-required")
    ? 45_000
    : 60_000;
}
