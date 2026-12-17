import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { hasUnseenRunFailure } from "@t3tools/client-runtime/state/thread-settled";

import {
  hasUnseenCompletion,
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
} from "../Sidebar.logic";

export const AGGREGATE_RING_ORDER = ["needsInput", "working", "waiting", "failed", "done"] as const;

export type AggregateRingStatusKind = (typeof AGGREGATE_RING_ORDER)[number];

/**
 * Per-member state used to derive ring transitions (especially completion checks) from actual
 * per-thread state changes rather than net aggregate count deltas.
 */
export type AggregateRingMemberState =
  | AggregateRingStatusKind
  | "completed"
  | "disconnected"
  | "idle";

export type AggregateRingMemberStates = Readonly<Record<string, AggregateRingMemberState>>;

export interface AggregateRingCounts {
  readonly needsInput?: number | undefined;
  readonly working?: number | undefined;
  readonly waiting?: number | undefined;
  readonly failed?: number | undefined;
  readonly done?: number | undefined;
}

export interface NormalizedAggregateRingCounts {
  readonly needsInput: number;
  readonly working: number;
  readonly waiting: number;
  readonly failed: number;
  readonly done: number;
}

export interface FittedAggregateRingGroup {
  readonly kind: AggregateRingStatusKind;
  readonly count: number;
  readonly shownRings: number;
  readonly overflowLabel: string | null;
}

export interface FittedAggregateRingLayout {
  readonly groups: readonly FittedAggregateRingGroup[];
  /** Lower-priority status groups folded into a trailing "+N" when minimum ring sizes still exceed budget. */
  readonly overflowGroups: readonly {
    readonly kind: AggregateRingStatusKind;
    readonly count: number;
  }[];
  readonly overflowCount: number;
  readonly totalWidthPx: number;
}

export interface AggregateRingKindTransition {
  /** Ring indices at or above this index spin in once (or wiggle for needsInput). */
  readonly enteringFromIndex: number | null;
  /** Whether the "+N" / "N" overflow counter pops once. */
  readonly popOverflow: boolean;
  /** Whether the needs-input bubble wiggles twice. */
  readonly wiggle: boolean;
  /** Number of visible rings that finished and should turn into a green ✓ and drop out. */
  readonly exitingFinishedCount: number;
}

const AGGREGATE_RING_SIZE_PX = 14;
const AGGREGATE_RING_OVERLAP_PX = 6;
const RING_STEP_PX = AGGREGATE_RING_SIZE_PX - AGGREGATE_RING_OVERLAP_PX;
const GROUP_GAP_PX = 6;
const LABEL_GAP_PX = 2;
const CHAR_WIDTH_PX = 7;

export function normalizeAggregateRingCounts(
  counts: AggregateRingCounts,
): NormalizedAggregateRingCounts {
  const clamp = (value: number | undefined) =>
    value !== undefined && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  return {
    needsInput: clamp(counts.needsInput),
    working: clamp(counts.working),
    waiting: clamp(counts.waiting),
    failed: clamp(counts.failed),
    done: clamp(counts.done),
  };
}

export function aggregateRingCountsKey(counts: NormalizedAggregateRingCounts): string {
  return `${counts.needsInput}:${counts.working}:${counts.waiting}:${counts.failed}:${counts.done}`;
}

export function hasAnyAggregateRingCounts(counts: NormalizedAggregateRingCounts): boolean {
  return (
    counts.needsInput > 0 ||
    counts.working > 0 ||
    counts.waiting > 0 ||
    counts.failed > 0 ||
    counts.done > 0
  );
}

function formatAggregateOverflowLabel(count: number, shownRings: number): string | null {
  if (count <= shownRings) return null;
  if (shownRings <= 1) return String(count);
  return `+${count - shownRings}`;
}

export function estimateAggregateGroupWidthPx(count: number, shownRings: number): number {
  const ringsWidth = AGGREGATE_RING_SIZE_PX + Math.max(0, shownRings - 1) * RING_STEP_PX;
  const label = formatAggregateOverflowLabel(count, shownRings);
  if (label === null) return ringsWidth;
  return ringsWidth + LABEL_GAP_PX + Math.ceil(label.length * CHAR_WIDTH_PX);
}

function estimateFoldedOverflowWidthPx(overflowCount: number): number {
  return Math.ceil(`+${overflowCount}`.length * CHAR_WIDTH_PX);
}

/** Strictly-decreasing shownRings steps so shrinking never makes a group wider (e.g. 3 rings → 1 ring + "3"). */
function shrinkStepsForCount(count: number): readonly number[] {
  if (count >= 4) return [3, 2, 1];
  if (count === 3) return [3, 1];
  if (count === 2) return [2];
  return [1];
}

export function fitAggregateRingGroups(
  counts: NormalizedAggregateRingCounts,
  availableWidthPx: number | null,
): FittedAggregateRingLayout {
  const entries = AGGREGATE_RING_ORDER.flatMap((kind) => {
    const count = counts[kind];
    if (count <= 0) return [];
    const steps = shrinkStepsForCount(count);
    return [{ kind, count, steps, stepIndex: 0 }];
  });
  if (entries.length === 0) {
    return { groups: [], overflowGroups: [], overflowCount: 0, totalWidthPx: 0 };
  }

  let overflowGroups: Array<{ readonly kind: AggregateRingStatusKind; readonly count: number }> =
    [];
  let overflowCount = 0;

  const totalWidth = () => {
    let sum = entries.length > 1 ? (entries.length - 1) * GROUP_GAP_PX : 0;
    for (const entry of entries) {
      sum += estimateAggregateGroupWidthPx(entry.count, entry.steps[entry.stepIndex]!);
    }
    if (overflowCount > 0) {
      sum += (entries.length > 0 ? GROUP_GAP_PX : 0) + estimateFoldedOverflowWidthPx(overflowCount);
    }
    return sum;
  };

  if (availableWidthPx !== null && Number.isFinite(availableWidthPx)) {
    const budget = Math.max(0, availableWidthPx);
    // Stage 1: shrink largest shrinkable group down toward 1 ring + N.
    while (totalWidth() > budget) {
      let bestIndex = -1;
      let bestWidth = -1;
      let bestCount = -1;
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        if (entry.stepIndex + 1 >= entry.steps.length) continue;
        const width = estimateAggregateGroupWidthPx(entry.count, entry.steps[entry.stepIndex]!);
        if (width > bestWidth || (width === bestWidth && entry.count > bestCount)) {
          bestIndex = i;
          bestWidth = width;
          bestCount = entry.count;
        }
      }
      if (bestIndex === -1) break;
      entries[bestIndex]!.stepIndex += 1;
    }

    // Stage 2: fold lowest-priority (rightmost) groups into a trailing "+N" so rings never exceed budget.
    while (entries.length > 0 && totalWidth() > budget) {
      const dropped = entries.pop()!;
      overflowGroups.unshift({ kind: dropped.kind, count: dropped.count });
      overflowCount += dropped.count;
    }

    // Stage 3: if even the standalone "+N" badge cannot fit without truncating the name, omit it.
    if (entries.length === 0 && overflowCount > 0 && totalWidth() > budget) {
      overflowGroups = [];
      overflowCount = 0;
    }
  }

  const groups = entries.map((entry) => {
    const shownRings = entry.steps[entry.stepIndex]!;
    return {
      kind: entry.kind,
      count: entry.count,
      shownRings,
      overflowLabel: formatAggregateOverflowLabel(entry.count, shownRings),
    };
  });

  return {
    groups,
    overflowGroups,
    overflowCount,
    totalWidthPx: totalWidth(),
  };
}

export function planAggregateRingTransition(input: {
  readonly prevCounts: NormalizedAggregateRingCounts;
  readonly nextCounts: NormalizedAggregateRingCounts;
  readonly prevShownByKind: Readonly<Record<AggregateRingStatusKind, number>>;
  readonly nextShownByKind: Readonly<Record<AggregateRingStatusKind, number>>;
  readonly prevMembers?: AggregateRingMemberStates | undefined;
  readonly nextMembers?: AggregateRingMemberStates | undefined;
}): Readonly<Record<AggregateRingStatusKind, AggregateRingKindTransition>> {
  const result = {} as Record<AggregateRingStatusKind, AggregateRingKindTransition>;
  const { prevMembers, nextMembers } = input;

  let hasNewNeedsInput = false;
  let completedWorking = 0;
  let completedWaiting = 0;
  if (prevMembers && nextMembers) {
    for (const [id, nextState] of Object.entries(nextMembers)) {
      if (nextState === "needsInput" && prevMembers[id] !== "needsInput") {
        hasNewNeedsInput = true;
      }
      if (nextState === "done" || nextState === "completed") {
        const prevState = prevMembers[id];
        if (prevState === "working") completedWorking += 1;
        else if (prevState === "waiting") completedWaiting += 1;
      }
    }
  }

  for (const kind of AGGREGATE_RING_ORDER) {
    const prevCount = input.prevCounts[kind];
    const nextCount = input.nextCounts[kind];
    const prevShown = input.prevShownByKind[kind];
    const nextShown = input.nextShownByKind[kind];

    const completed =
      kind === "working" ? completedWorking : kind === "waiting" ? completedWaiting : 0;
    const exitingFinishedCount =
      prevShown < prevCount && nextCount >= prevShown ? 0 : Math.min(prevShown, completed);
    if (prevCount === nextCount) {
      result[kind] = {
        enteringFromIndex: null,
        popOverflow: false,
        wiggle: kind === "needsInput" && nextCount > 0 && hasNewNeedsInput,
        exitingFinishedCount,
      };
      continue;
    }

    if (nextCount > prevCount) {
      if (kind === "needsInput") {
        result[kind] = {
          enteringFromIndex: prevCount === 0 ? 0 : nextShown > prevShown ? prevShown : null,
          popOverflow: prevCount > 0 && nextShown === prevShown && nextCount > nextShown,
          wiggle: true,
          exitingFinishedCount,
        };
      } else if (prevCount === 0) {
        result[kind] = {
          enteringFromIndex: 0,
          popOverflow: nextCount > nextShown,
          wiggle: false,
          exitingFinishedCount,
        };
      } else if (nextShown > prevShown) {
        result[kind] = {
          enteringFromIndex: prevShown,
          popOverflow: nextCount > nextShown,
          wiggle: false,
          exitingFinishedCount,
        };
      } else {
        // Landed in the overflow: only "+N" / "N" pops.
        result[kind] = {
          enteringFromIndex: null,
          popOverflow: true,
          wiggle: false,
          exitingFinishedCount,
        };
      }
      continue;
    }

    // Count decreased.
    if (kind === "needsInput") {
      // Answering removes needs-input silently unless another thread newly asked in the same render.
      result[kind] = {
        enteringFromIndex: null,
        popOverflow: false,
        wiggle: nextCount > 0 && hasNewNeedsInput,
        exitingFinishedCount,
      };
      continue;
    }

    if (kind === "working" || kind === "waiting") {
      const wasInOverflow = prevCount > prevShown && nextShown === prevShown && nextCount > 0;
      if (wasInOverflow) {
        result[kind] = {
          enteringFromIndex: null,
          popOverflow: true,
          wiggle: false,
          exitingFinishedCount,
        };
      } else {
        result[kind] = {
          enteringFromIndex: null,
          popOverflow: false,
          wiggle: false,
          exitingFinishedCount,
        };
      }
      continue;
    }

    // Done or failed count decreased (e.g., settled or viewed).
    result[kind] = {
      enteringFromIndex: null,
      popOverflow: prevCount > prevShown && nextShown === prevShown && nextCount > 0,
      wiggle: false,
      exitingFinishedCount,
    };
  }
  return result;
}

export interface ThreadAggregateSummary {
  readonly counts: NormalizedAggregateRingCounts;
  readonly memberStates: AggregateRingMemberStates;
}

export function aggregateMemberState(
  thread: EnvironmentThreadShell,
  status = resolveSidebarRowStatus(thread),
): AggregateRingMemberState {
  switch (status) {
    case "preparing":
    case "working":
      return "working";
    case "waiting":
      return "waiting";
    case "approval":
    case "input":
    case "request":
      return "needsInput";
    case "limited":
    case "failed":
      return "failed";
    case "connecting":
    case "reconnecting":
    case "offline":
      return "disconnected";
    case "ready":
      if (thread.latestRun?.status === "failed") return "failed";
      if (thread.connectionPhase && thread.connectionPhase !== "connected") return "idle";
      if (thread.pullRequests.some((pr) => pr.watch != null)) return "waiting";
      return thread.latestRun?.status === "completed" ? "completed" : "idle";
    default:
      return "idle";
  }
}

/**
 * Sidebar aggregate done check: unlike the shared unread helper (which treats missing
 * `lastVisitedAt` as read so legacy rows don't all highlight), a never-visited completed
 * thread counts as unseen done here until opened.
 */
export function hasUnseenAggregateCompletion(
  thread: Pick<EnvironmentThreadShell, "latestRun" | "lastVisitedAt">,
  localLastVisitedAt?: string | undefined,
): boolean {
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  if (lastVisitedAt) {
    return hasUnseenCompletion({ ...thread, lastVisitedAt });
  }
  const completedAt = thread.latestRun?.completedAt;
  if (!completedAt) return false;
  if (thread.latestRun?.status === "interrupted" || thread.latestRun?.status === "cancelled") {
    return false;
  }
  return !Number.isNaN(Date.parse(completedAt));
}

export function summarizeThreadStatusesForAggregate(
  threads: readonly EnvironmentThreadShell[],
  options?: {
    readonly localLastVisitedAtById?: Readonly<Record<string, string | undefined>>;
    readonly liveOnly?: boolean;
  },
): ThreadAggregateSummary {
  const counts = { needsInput: 0, working: 0, waiting: 0, failed: 0, done: 0 };
  const memberStates: Record<string, AggregateRingMemberState> = {};
  for (const thread of threads) {
    if (thread.settledOverride === "settled") continue;
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const state = aggregateMemberState(thread);
    memberStates[key] = state;
    switch (state) {
      case "working":
      case "waiting":
      case "needsInput":
        counts[state] += 1;
        break;
      case "failed":
      case "completed": {
        if (options?.liveOnly) break;
        if (
          state === "completed" &&
          hasUnseenAggregateCompletion(thread, options?.localLastVisitedAtById?.[key])
        ) {
          counts.done += 1;
        }
        if (state === "failed") {
          const visited = {
            ...thread,
            lastVisitedAt: resolveThreadLastVisitedAt(
              thread.lastVisitedAt,
              options?.localLastVisitedAtById?.[key],
            ),
          };
          if (thread.latestRun?.status !== "failed" || hasUnseenRunFailure(visited)) {
            counts.failed += 1;
          }
        }
        break;
      }
    }
  }
  return { counts, memberStates };
}

export type ShowMoreRingSegment = "working" | "waiting";

export const SHOW_MORE_RING_RADIUS = 10;
export const SHOW_MORE_RING_CIRCUMFERENCE = 2 * Math.PI * SHOW_MORE_RING_RADIUS;
// Matches Lucide CircleDashedIcon's 8-dash rhythm (C / 8 ≈ 7.854) and inter-dash gap (~4.05).
const SHOW_MORE_RING_DASH_SLOTS = 8;
const SHOW_MORE_RING_TARGET_PITCH = SHOW_MORE_RING_CIRCUMFERENCE / SHOW_MORE_RING_DASH_SLOTS;
export const SHOW_MORE_RING_ARC_GAP = 4.05;
export const SHOW_MORE_RING_MIN_DASH = 2.5;

export interface ShowMoreSplitRingArc {
  readonly kind: ShowMoreRingSegment;
  readonly count: number;
  readonly fraction: number;
  readonly arcLength: number;
  readonly dashOffset: number;
  readonly dashArray: string;
}

export interface ShowMoreSplitRingGeometry {
  readonly mode: "none" | "working" | "waiting" | "split";
  readonly working: number;
  readonly waiting: number;
  readonly total: number;
  readonly circumference: number;
  readonly gap: number;
  readonly workingArc: ShowMoreSplitRingArc | null;
  readonly waitingArc: ShowMoreSplitRingArc | null;
}

type ShowMoreStatusSlot = "needsInput" | "ring" | "failed" | "done";

export interface ShowMoreStatusSummary {
  readonly hasNeedsInput: boolean;
  readonly hasFailed: boolean;
  readonly hasDone: boolean;
  readonly ringSegments: readonly ShowMoreRingSegment[];
  readonly ring: ShowMoreSplitRingGeometry;
  readonly slots: readonly ShowMoreStatusSlot[];
  readonly tooltipItems: readonly {
    readonly kind: AggregateRingStatusKind;
    readonly count: number;
  }[];
}

function roundSvg(value: number): number {
  return Math.round(value * 100) / 100;
}

function buildDashedArcArray(arcLength: number, circumference: number, gap: number): string {
  let dashCount = Math.max(1, Math.round((arcLength + gap) / SHOW_MORE_RING_TARGET_PITCH));
  while (
    dashCount > 1 &&
    (arcLength - (dashCount - 1) * gap) / dashCount < SHOW_MORE_RING_MIN_DASH
  ) {
    dashCount -= 1;
  }
  if (dashCount <= 1) {
    const dash = roundSvg(arcLength);
    return `${dash} ${roundSvg(Math.max(0, circumference - dash))}`;
  }
  const dash = roundSvg((arcLength - (dashCount - 1) * gap) / dashCount);
  const roundedGap = roundSvg(gap);
  const drawnSpan = dashCount * dash + (dashCount - 1) * roundedGap;
  const trailingGap = roundSvg(Math.max(0, circumference - drawnSpan));
  const parts: number[] = [];
  for (let i = 0; i < dashCount; i += 1) {
    parts.push(dash);
    parts.push(i + 1 < dashCount ? roundedGap : trailingGap);
  }
  return parts.join(" ");
}

export function computeShowMoreSplitRing(
  counts: Pick<AggregateRingCounts, "working" | "waiting">,
): ShowMoreSplitRingGeometry {
  const normalized = normalizeAggregateRingCounts(counts);
  const { working, waiting } = normalized;
  const total = working + waiting;
  const circumference = SHOW_MORE_RING_CIRCUMFERENCE;

  if (total === 0) {
    return {
      mode: "none",
      working: 0,
      waiting: 0,
      total: 0,
      circumference,
      gap: 0,
      workingArc: null,
      waitingArc: null,
    };
  }

  if (waiting === 0) {
    return {
      mode: "working",
      working,
      waiting: 0,
      total: working,
      circumference,
      gap: 0,
      workingArc: {
        kind: "working",
        count: working,
        fraction: 1,
        arcLength: circumference,
        dashOffset: 0,
        dashArray: `${roundSvg(circumference)} 0`,
      },
      waitingArc: null,
    };
  }

  if (working === 0) {
    return {
      mode: "waiting",
      working: 0,
      waiting,
      total: waiting,
      circumference,
      gap: 0,
      workingArc: null,
      waitingArc: {
        kind: "waiting",
        count: waiting,
        fraction: 1,
        arcLength: circumference,
        dashOffset: 0,
        dashArray: `${roundSvg(circumference)} 0`,
      },
    };
  }

  const gap = SHOW_MORE_RING_ARC_GAP;
  const minSpan = gap + SHOW_MORE_RING_MIN_DASH;
  const workingFraction = working / total;
  const waitingFraction = waiting / total;
  const rawWorkingSpan = circumference * workingFraction;
  const workingSpan = Math.min(circumference - minSpan, Math.max(minSpan, rawWorkingSpan));
  const waitingSpan = circumference - workingSpan;
  const workingArcLength = Math.max(SHOW_MORE_RING_MIN_DASH, workingSpan - gap);
  const waitingArcLength = Math.max(SHOW_MORE_RING_MIN_DASH, waitingSpan - gap);

  return {
    mode: "split",
    working,
    waiting,
    total,
    circumference,
    gap,
    workingArc: {
      kind: "working",
      count: working,
      fraction: workingFraction,
      arcLength: workingArcLength,
      dashOffset: -roundSvg(gap / 2),
      dashArray: buildDashedArcArray(workingArcLength, circumference, gap),
    },
    waitingArc: {
      kind: "waiting",
      count: waiting,
      fraction: waitingFraction,
      arcLength: waitingArcLength,
      dashOffset: -roundSvg(workingSpan + gap / 2),
      dashArray: buildDashedArcArray(waitingArcLength, circumference, gap),
    },
  };
}

export function summarizeShowMoreStatus(counts: AggregateRingCounts): ShowMoreStatusSummary {
  const normalized = normalizeAggregateRingCounts(counts);
  const ring = computeShowMoreSplitRing(normalized);
  const ringSegments: ShowMoreRingSegment[] = [];
  if (normalized.working > 0) ringSegments.push("working");
  if (normalized.waiting > 0) ringSegments.push("waiting");

  const slots: ShowMoreStatusSlot[] = [];
  for (const kind of AGGREGATE_RING_ORDER) {
    if (normalized[kind] <= 0) continue;
    if (kind === "working" || kind === "waiting") {
      if (!slots.includes("ring")) slots.push("ring");
    } else {
      slots.push(kind);
    }
  }

  const tooltipItems: Array<{
    readonly kind: AggregateRingStatusKind;
    readonly count: number;
  }> = [];
  if (normalized.working > 0) tooltipItems.push({ kind: "working", count: normalized.working });
  if (normalized.waiting > 0) tooltipItems.push({ kind: "waiting", count: normalized.waiting });
  if (normalized.needsInput > 0) {
    tooltipItems.push({ kind: "needsInput", count: normalized.needsInput });
  }
  if (normalized.failed > 0) tooltipItems.push({ kind: "failed", count: normalized.failed });
  if (normalized.done > 0) tooltipItems.push({ kind: "done", count: normalized.done });

  return {
    hasNeedsInput: normalized.needsInput > 0,
    hasFailed: normalized.failed > 0,
    hasDone: normalized.done > 0,
    ringSegments,
    ring,
    slots,
    tooltipItems,
  };
}
