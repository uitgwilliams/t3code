import type {
  PullRequestCheck,
  PullRequestChecks,
  PullRequestDetail,
  PullRequestChecksState,
  PullRequestState,
} from "@t3tools/contracts/pullRequest";

const PULL_REQUEST_CHECKS_GRACE_WINDOW_MS = 3 * 60_000;
const PULL_REQUEST_CHECKS_FRESH_HEAD_FAST_POLL_MS = 60_000;
const PULL_REQUEST_CHECKS_ACTIVE_POLL_INTERVAL_MS = 45_000;
const PULL_REQUEST_CHECKS_SETTLED_POLL_INTERVAL_MS = 60_000;
const PULL_REQUEST_CHECKS_BACKOFF_POLL_INTERVAL_MS = 90_000;
/** Slow PR-state poll for open drafts so external draft-to-ready transitions are picked up. */
export const PULL_REQUEST_DRAFT_REFRESH_INTERVAL_MS = 2 * 60_000;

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

// Azure DevOps and TanStack Source report PR creation time as `updatedAt` while open.
const UNRELIABLE_HEAD_UPDATED_AT_PROVIDERS = new Set<string>(["azure-devops", "tanstack-source"]);

function providerTracksHeadUpdatedAt(provider: string | undefined): boolean {
  return provider === undefined || !UNRELIABLE_HEAD_UPDATED_AT_PROVIDERS.has(provider);
}

export interface PullRequestChecksTiming {
  readonly provider?: string | undefined;
  readonly observedAt?: number | undefined;
  readonly headUpdatedAt?: string | number | null | undefined;
}

function parseTimestampMs(value: string | number | null | undefined): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value === "string" && value.length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function emptyHeadAgeMs(timing: PullRequestChecksTiming): number | null {
  const observedAt = parseTimestampMs(timing.observedAt);
  const headAt = parseTimestampMs(timing.headUpdatedAt);
  if (observedAt === null || headAt === null) return null;
  // Clamp small clock skew so a brand-new push is still treated as fresh.
  return Math.max(0, observedAt - headAt);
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

/** Resolve the checks badge for list/summary surfaces from full checks when available. */
export function resolvePullRequestSummaryChecksState(input: {
  readonly state?: PullRequestState | undefined;
  readonly isDraft?: boolean | undefined;
  readonly checksState?: PullRequestChecksState | null | undefined;
  readonly checks?: ReadonlyArray<PullRequestCheck> | undefined;
}): PullRequestChecksState | null {
  if (input.checks !== undefined) {
    return pullRequestChecksRollupState(input.checks);
  }
  return input.checksState ?? null;
}

export function isWaitingForFreshHeadChecks(
  input: {
    readonly checks: ReadonlyArray<PullRequestCheck>;
    readonly loaded: boolean;
    readonly isDraft?: boolean | undefined;
  } & PullRequestChecksTiming,
): boolean {
  if (input.isDraft === true || input.checks.length > 0) return false;
  if (!input.loaded) return true;
  const age = emptyHeadAgeMs(input);
  return age !== null && age < PULL_REQUEST_CHECKS_GRACE_WINDOW_MS;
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

/** Checks still running (or a brand-new empty head) poll tighter, then back off to a slow poll. */
export function pullRequestChecksRefreshIntervalMs(
  checks: ReadonlyArray<PullRequestCheck>,
  options: PullRequestChecksTiming & {
    readonly loaded?: boolean | undefined;
    readonly isDraft?: boolean | undefined;
  } = {},
): number {
  if (checks.some((check) => check.status === "pending" || check.status === "action-required")) {
    return PULL_REQUEST_CHECKS_ACTIVE_POLL_INTERVAL_MS;
  }
  if (checks.length === 0 && options.isDraft !== true) {
    if (!providerTracksHeadUpdatedAt(options.provider)) {
      return PULL_REQUEST_CHECKS_ACTIVE_POLL_INTERVAL_MS;
    }
    const age = emptyHeadAgeMs(options);
    if (age !== null && age < PULL_REQUEST_CHECKS_GRACE_WINDOW_MS) {
      return age < PULL_REQUEST_CHECKS_FRESH_HEAD_FAST_POLL_MS
        ? PULL_REQUEST_CHECKS_ACTIVE_POLL_INTERVAL_MS
        : PULL_REQUEST_CHECKS_BACKOFF_POLL_INTERVAL_MS;
    }
    return PULL_REQUEST_DRAFT_REFRESH_INTERVAL_MS;
  }
  return PULL_REQUEST_CHECKS_SETTLED_POLL_INTERVAL_MS;
}

/**
 * Poll open non-draft PRs (dropping to a slow cadence after the empty-head grace window) and
 * drafts with active checks. Stop only for closed/merged PRs or drafts without active checks
 * (which use `shouldPollPullRequestDraftState`).
 */
export function shouldPollPullRequestChecks(
  input: {
    readonly state?: PullRequestState | undefined;
    readonly checks: ReadonlyArray<PullRequestCheck>;
    readonly loaded: boolean;
    readonly isDraft?: boolean | undefined;
  } & PullRequestChecksTiming,
): boolean {
  if (input.state !== undefined && input.state !== "open") return false;
  if (
    input.checks.some((check) => check.status === "pending" || check.status === "action-required")
  ) {
    return true;
  }
  return input.isDraft !== true;
}

/** Return the newest valid ISO timestamp across detail, summary, and list observations. */
export function latestPullRequestHeadUpdatedAt(
  ...timestamps: ReadonlyArray<string | null | undefined>
): string | undefined {
  let latest: string | undefined;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const value of timestamps) {
    const ms = parseTimestampMs(value);
    if (ms !== null && ms > latestMs) {
      latest = value ?? undefined;
      latestMs = ms;
    }
  }
  return latest;
}

export interface ObservedPullRequestHead {
  readonly scopeKey: string;
  readonly headSha: string | undefined;
  readonly changedAt: number | undefined;
}

/**
 * Track when the client first observed a new head SHA for a PR so fast 45s polling
 * restarts from observation time rather than an earlier push timestamp.
 */
export function advanceObservedPullRequestHead(
  previous: ObservedPullRequestHead,
  input: {
    readonly scopeKey: string;
    readonly headSha: string | undefined;
    readonly observedAt: number | undefined;
  },
): ObservedPullRequestHead {
  if (previous.scopeKey !== input.scopeKey) {
    return { scopeKey: input.scopeKey, headSha: input.headSha, changedAt: undefined };
  }
  if (input.headSha === undefined) return previous;
  if (previous.headSha === undefined) {
    return { scopeKey: input.scopeKey, headSha: input.headSha, changedAt: undefined };
  }
  if (previous.headSha === input.headSha) return previous;
  const observedAt = parseTimestampMs(input.observedAt);
  if (observedAt === null) return previous;
  return { scopeKey: input.scopeKey, headSha: input.headSha, changedAt: observedAt };
}

/**
 * Resolve checks and draft polling for an open PR detail panel (web and mobile).
 * Backs off empty open PRs only when `checks` supplies `headSha`, a head-tied `updatedAt`,
 * and its own `observedAt` on a provider whose `updatedAt` tracks pushes, falling back to 45s otherwise.
 */
export function resolvePullRequestPanelChecksPolling(
  input: {
    readonly state?: PullRequestState | undefined;
    readonly isDraft?: boolean | undefined;
    readonly checks: ReadonlyArray<PullRequestCheck>;
    readonly checksHeadSha?: string | undefined;
    readonly checksUpdatedAt?: string | undefined;
    readonly checksObservedAt?: number | undefined;
    readonly headObservedAt?: number | undefined;
  } & PullRequestChecksTiming,
): {
  readonly pollDraftState: boolean;
  readonly intervalMs: number;
} {
  const pollDraftState = shouldPollPullRequestDraftState({
    state: input.state,
    isDraft: input.isDraft,
    checks: input.checks,
  });
  if (input.checks.length === 0 && input.isDraft !== true) {
    const checksObservedAt = parseTimestampMs(input.checksObservedAt);
    const checksUpdatedAtMs = parseTimestampMs(input.checksUpdatedAt);
    if (
      input.checksHeadSha === undefined ||
      checksObservedAt === null ||
      checksUpdatedAtMs === null ||
      !providerTracksHeadUpdatedAt(input.provider)
    ) {
      return {
        pollDraftState,
        intervalMs: PULL_REQUEST_CHECKS_ACTIVE_POLL_INTERVAL_MS,
      };
    }
    const extraHeadUpdatedAtMs = parseTimestampMs(input.headUpdatedAt);
    const headObservedAtMs = parseTimestampMs(input.headObservedAt);
    const headTimestampMs = Math.max(
      checksUpdatedAtMs,
      extraHeadUpdatedAtMs ?? Number.NEGATIVE_INFINITY,
      headObservedAtMs ?? Number.NEGATIVE_INFINITY,
    );
    return {
      pollDraftState,
      intervalMs: pullRequestChecksRefreshIntervalMs(input.checks, {
        isDraft: input.isDraft,
        provider: input.provider,
        observedAt: checksObservedAt,
        headUpdatedAt: headTimestampMs,
      }),
    };
  }
  return {
    pollDraftState,
    intervalMs: pullRequestChecksRefreshIntervalMs(input.checks, {
      isDraft: input.isDraft,
      provider: input.provider,
      observedAt: input.checksObservedAt ?? input.observedAt,
      headUpdatedAt: input.headUpdatedAt,
    }),
  };
}

/** Keep a slow PR-state refresh on open drafts without active checks to notice draft-to-ready. */
export function shouldPollPullRequestDraftState(input: {
  readonly state?: PullRequestState | undefined;
  readonly isDraft?: boolean | undefined;
  readonly checks: ReadonlyArray<PullRequestCheck>;
}): boolean {
  return (
    input.state === "open" &&
    input.isDraft === true &&
    !input.checks.some((check) => check.status === "pending" || check.status === "action-required")
  );
}
