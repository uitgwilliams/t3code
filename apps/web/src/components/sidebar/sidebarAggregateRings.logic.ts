import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { hasUnseenRunFailure } from "@t3tools/client-runtime/state/thread-settled";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import {
  hasUnseenCompletion,
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
} from "../Sidebar.logic";

export const AGGREGATE_RING_ORDER = ["needsInput", "working", "waiting", "failed", "done"] as const;

export type AggregateRingStatusKind = (typeof AGGREGATE_RING_ORDER)[number];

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
const CHAR_WIDTH_PX = 6.5;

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
): readonly FittedAggregateRingGroup[] {
  const entries = AGGREGATE_RING_ORDER.flatMap((kind) => {
    const count = counts[kind];
    if (count <= 0) return [];
    const steps = shrinkStepsForCount(count);
    return [{ kind, count, steps, stepIndex: 0 }];
  });
  if (entries.length === 0) return [];

  const totalWidth = () => {
    let sum = (entries.length - 1) * GROUP_GAP_PX;
    for (const entry of entries) {
      sum += estimateAggregateGroupWidthPx(entry.count, entry.steps[entry.stepIndex]!);
    }
    return sum;
  };

  if (availableWidthPx !== null && Number.isFinite(availableWidthPx)) {
    const budget = Math.max(0, availableWidthPx);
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
  }

  return entries.map((entry) => {
    const shownRings = entry.steps[entry.stepIndex]!;
    return {
      kind: entry.kind,
      count: entry.count,
      shownRings,
      overflowLabel: formatAggregateOverflowLabel(entry.count, shownRings),
    };
  });
}

export function planAggregateRingTransition(input: {
  readonly prevCounts: NormalizedAggregateRingCounts;
  readonly nextCounts: NormalizedAggregateRingCounts;
  readonly prevShownByKind: Readonly<Record<AggregateRingStatusKind, number>>;
  readonly nextShownByKind: Readonly<Record<AggregateRingStatusKind, number>>;
}): Readonly<Record<AggregateRingStatusKind, AggregateRingKindTransition>> {
  const result = {} as Record<AggregateRingStatusKind, AggregateRingKindTransition>;
  for (const kind of AGGREGATE_RING_ORDER) {
    const prevCount = input.prevCounts[kind];
    const nextCount = input.nextCounts[kind];
    const prevShown = input.prevShownByKind[kind];
    const nextShown = input.nextShownByKind[kind];

    if (prevCount === nextCount) {
      result[kind] = {
        enteringFromIndex: null,
        popOverflow: false,
        wiggle: false,
        exitingFinishedCount: 0,
      };
      continue;
    }

    if (nextCount > prevCount) {
      if (kind === "needsInput") {
        result[kind] = {
          enteringFromIndex: prevCount === 0 ? 0 : nextShown > prevShown ? prevShown : null,
          popOverflow: prevCount > 0 && nextShown === prevShown && nextCount > nextShown,
          wiggle: true,
          exitingFinishedCount: 0,
        };
      } else if (prevCount === 0) {
        result[kind] = {
          enteringFromIndex: 0,
          popOverflow: nextCount > nextShown,
          wiggle: false,
          exitingFinishedCount: 0,
        };
      } else if (nextShown > prevShown) {
        result[kind] = {
          enteringFromIndex: prevShown,
          popOverflow: nextCount > nextShown,
          wiggle: false,
          exitingFinishedCount: 0,
        };
      } else {
        // Landed in the overflow: only "+N" / "N" pops.
        result[kind] = {
          enteringFromIndex: null,
          popOverflow: true,
          wiggle: false,
          exitingFinishedCount: 0,
        };
      }
      continue;
    }

    // Count decreased.
    if (kind === "needsInput") {
      // Answering removes needs-input silently.
      result[kind] = {
        enteringFromIndex: null,
        popOverflow: false,
        wiggle: false,
        exitingFinishedCount: 0,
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
          exitingFinishedCount: 0,
        };
      } else {
        result[kind] = {
          enteringFromIndex: null,
          popOverflow: false,
          wiggle: false,
          exitingFinishedCount: Math.max(1, prevShown - nextShown),
        };
      }
      continue;
    }

    // Done or failed count decreased (e.g., settled or viewed).
    result[kind] = {
      enteringFromIndex: null,
      popOverflow: prevCount > prevShown && nextShown === prevShown && nextCount > 0,
      wiggle: false,
      exitingFinishedCount: 0,
    };
  }
  return result;
}

export function countThreadStatusesForAggregate(
  threads: readonly EnvironmentThreadShell[],
  options?: {
    readonly localLastVisitedAtById?: Readonly<Record<string, string | undefined>>;
    readonly liveOnly?: boolean;
  },
): NormalizedAggregateRingCounts {
  const localVisits = options?.localLastVisitedAtById;
  const liveOnly = options?.liveOnly === true;
  let needsInput = 0;
  let working = 0;
  let waiting = 0;
  let failed = 0;
  let done = 0;

  for (const thread of threads) {
    const withVisited = {
      ...thread,
      lastVisitedAt: resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        localVisits?.[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
      ),
    };
    switch (resolveSidebarRowStatus(withVisited)) {
      case "preparing":
      case "working":
        working += 1;
        break;
      case "approval":
      case "input":
      case "request":
        needsInput += 1;
        break;
      case "limited":
        if (!liveOnly) failed += 1;
        else needsInput += 1;
        break;
      case "failed":
        if (!liveOnly) failed += 1;
        break;
      case "waiting":
        if (
          (withVisited.runtime?.status === "running" && withVisited.blockedOnThreadWait === true) ||
          backgroundWorkHoldsCompletion(withVisited.pendingBackgroundTasks ?? [])
        ) {
          waiting += 1;
        } else if (!liveOnly && hasUnseenRunFailure(withVisited)) {
          failed += 1;
        } else if (!liveOnly && hasUnseenCompletion(withVisited)) {
          done += 1;
        }
        break;
      case "ready":
        if (!liveOnly && hasUnseenRunFailure(withVisited)) {
          failed += 1;
        } else if (!liveOnly && hasUnseenCompletion(withVisited)) {
          done += 1;
        }
        break;
      default:
        break;
    }
  }

  return { needsInput, working, waiting, failed, done };
}
