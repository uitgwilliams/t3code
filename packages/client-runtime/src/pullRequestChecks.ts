import type {
  PullRequestCheck,
  PullRequestChecks,
  PullRequestChecksState,
  PullRequestDetail,
} from "@t3tools/contracts";

export type PullRequestChecksClassification =
  | "none"
  | "draft"
  | "skipped"
  | "pending"
  | "failing"
  | "passing";

export interface ClassifyPullRequestChecksOptions {
  readonly isDraft?: boolean | undefined;
}

export function classifyPullRequestChecks(
  checks: ReadonlyArray<PullRequestCheck>,
  options: ClassifyPullRequestChecksOptions = {},
): PullRequestChecksClassification {
  if (checks.some((check) => check.status === "failure" || check.status === "cancelled")) {
    return "failing";
  }
  if (checks.some((check) => check.status === "pending" || check.status === "action-required")) {
    return "pending";
  }
  if (checks.some((check) => check.status === "success")) {
    return "passing";
  }
  if (options.isDraft === true) return "draft";
  return checks.length === 0 ? "none" : "skipped";
}

export function pullRequestChecksRollupState(
  checks: ReadonlyArray<PullRequestCheck>,
): PullRequestChecksState | null {
  const state = classifyPullRequestChecks(checks);
  return state === "failing" || state === "pending" || state === "passing" ? state : null;
}

const EMPTIED_GROUP = /\((?:[ ,]|\0p)*\)|\[(?:[ ,]|\0p)*\]/g;
// The lookbehind starts each separator run once, keeping every pass linear.
const SEPARATOR_BEFORE_PLACEHOLDER = /(?<![ ,/|:\u2013-]) ?(?:[,/|:\u2013-] ?)+(?=\0p)/g;
const SEPARATOR_AFTER_LEADING_PLACEHOLDER = /(^|[([])((?: ?\0p)+) ?(?:[,/|:\u2013-] ?)+/g;
// Real check names are short; the cleanup passes are quadratic on pathological input.
const MAX_CLEANED_NAME_LENGTH = 1_000;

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
  if (cursor === 0 || name.length > MAX_CLEANED_NAME_LENGTH) return name;

  marked += name.slice(cursor, start === -1 ? name.length : start).replaceAll("\0", "\0l");
  // Placeholders stay as markers while their separators and emptied groups are dropped.
  let cleaned = marked.replace(/\s+/g, " ");
  for (let previous = ""; previous !== cleaned;) {
    previous = cleaned;
    cleaned = cleaned
      .replace(EMPTIED_GROUP, (group) => (group.includes("\0p") ? "\0p" : group))
      .replace(SEPARATOR_BEFORE_PLACEHOLDER, "")
      .replace(SEPARATOR_AFTER_LEADING_PLACEHOLDER, "$1$2");
  }
  cleaned = cleaned
    .replace(/ ?(?:\0p ?)+/g, (run, offset: number, text: string) => {
      const before = text[offset - 1];
      const after = text[offset + run.length];
      const edge = before === undefined || before === "(" || before === "[";
      if (edge || after === undefined || after === ")" || after === "]") return "";
      return run.includes(" ") ? " " : "";
    })
    .replaceAll("\0l", "\0")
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
  return checks.some((check) => check.status === "pending" || check.status === "action-required")
    ? 45_000
    : 60_000;
}

/** Stop polling drafts with no active checks and snapshots that already reported no runs. */
export function shouldPollPullRequestChecks(input: {
  readonly checks: ReadonlyArray<PullRequestCheck>;
  readonly loaded: boolean;
  readonly isDraft?: boolean | undefined;
}): boolean {
  if (
    input.checks.some((check) => check.status === "pending" || check.status === "action-required")
  ) {
    return true;
  }
  if (input.isDraft === true) return false;
  return !(input.loaded && input.checks.length === 0);
}
