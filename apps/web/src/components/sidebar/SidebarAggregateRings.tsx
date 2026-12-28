import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { shallow } from "zustand/vanilla/shallow";
import { part, plural, useGT } from "gt-react";
import {
  ChevronDownIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  MessageCircleQuestionIcon,
} from "lucide-react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  AGGREGATE_RING_ORDER,
  SHOW_MORE_RING_RADIUS,
  aggregateRingCountsKey,
  fitAggregateRingGroups,
  hasAnyAggregateRingCounts,
  normalizeAggregateRingCounts,
  planAggregateRingTransition,
  summarizeShowMoreStatus,
  type AggregateRingCounts,
  type AggregateRingKindTransition,
  type AggregateRingMemberStates,
  type AggregateRingStatusKind,
  type FittedAggregateRingGroup,
  type NormalizedAggregateRingCounts,
  type ShowMoreSplitRingGeometry,
} from "./sidebarAggregateRings.logic";

export interface SidebarWidthStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => number | null;
  readonly attach: (element: Element) => () => void;
}

export function createSidebarWidthStore(): SidebarWidthStore {
  let width: number | null = null;
  const listeners = new Set<() => void>();
  const setWidth = (next: number | null) => {
    if (width === next) return;
    width = next;
    for (const listener of listeners) listener();
  };
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => width,
    attach: (element) => {
      const initial = Math.round(element.getBoundingClientRect().width);
      if (initial > 0) setWidth(initial);
      return observeResize(element, (entries) => {
        const entry = entries.at(-1);
        if (!entry) return;
        const next = Math.round(entry.contentRect.width);
        if (next > 0) setWidth(next);
      });
    },
  };
}

const NULL_WIDTH_STORE: SidebarWidthStore = {
  subscribe: () => () => {},
  getSnapshot: () => null,
  attach: () => () => {},
};

const SidebarMeasuredWidthContext = createContext<SidebarWidthStore>(NULL_WIDTH_STORE);

export const SidebarMeasuredWidthProvider = SidebarMeasuredWidthContext.Provider;

function useSidebarMeasuredWidth(): number | null {
  const store = useContext(SidebarMeasuredWidthContext);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

const FINISH_EXIT_DURATION_MS = 450;

const RING_ICONS = {
  needsInput: MessageCircleQuestionIcon,
  working: CircleDashedIcon,
  waiting: CircleDotDashedIcon,
  failed: CircleAlertIcon,
  done: CircleCheckIcon,
} as const;

const RING_TONE_CLASS_NAME: Record<AggregateRingStatusKind, string> = {
  needsInput: "text-warning-foreground",
  working: "text-info-foreground",
  waiting: "text-muted-foreground",
  failed: "text-error-foreground",
  done: "text-success-foreground",
};

// Cuts a 1px halo behind the overlapping next ring (-6px overlap on a 14px ring) so stacked
// rings stay crisp over any row background (normal, hover, active, attention, light or dark).
const OVERLAPPED_RING_MASK_CLASS_NAME =
  "[mask-image:radial-gradient(circle_at_0.9375rem_50%,transparent_0.46875rem,black_0.5rem)]";

const EMPTY_TRANSITION: AggregateRingKindTransition = {
  enteringFromIndex: null,
  popOverflow: false,
  wiggle: false,
  exitingFinishedCount: 0,
};

const EMPTY_TRANSITIONS: Readonly<Record<AggregateRingStatusKind, AggregateRingKindTransition>> = {
  needsInput: EMPTY_TRANSITION,
  working: EMPTY_TRANSITION,
  waiting: EMPTY_TRANSITION,
  failed: EMPTY_TRANSITION,
  done: EMPTY_TRANSITION,
};

interface ExitingFinishedGhost {
  readonly id: number;
  readonly kind: AggregateRingStatusKind;
}

const EMPTY_GHOSTS: readonly ExitingFinishedGhost[] = [];

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function shownByKindFromFitted(
  fitted: readonly FittedAggregateRingGroup[],
): Record<AggregateRingStatusKind, number> {
  const map: Record<AggregateRingStatusKind, number> = {
    needsInput: 0,
    working: 0,
    waiting: 0,
    failed: 0,
    done: 0,
  };
  for (const group of fitted) map[group.kind] = group.shownRings;
  return map;
}

function shownByKindKey(shown: Readonly<Record<AggregateRingStatusKind, number>>): string {
  return `${shown.needsInput}:${shown.working}:${shown.waiting}:${shown.failed}:${shown.done}`;
}

function measureAvailableRingsWidth(ringsEl: HTMLElement, minTitleWidthPx?: number): number | null {
  const row = ringsEl.closest<HTMLElement>("[data-aggregate-row]");
  const titleSlot = row?.querySelector<HTMLElement>("[data-aggregate-title-slot]");
  if (!row || !titleSlot || row.clientWidth === 0 || titleSlot.clientWidth === 0) return null;

  const computed = getComputedStyle(titleSlot);
  const gap = Number.parseFloat(computed.columnGap || "0") || 0;
  let naturalChildrenWidth = 0;
  let visibleChildCount = 0;

  for (const child of titleSlot.children) {
    if (!(child instanceof HTMLElement)) continue;
    visibleChildCount += 1;
    if (child.hasAttribute("data-aggregate-filler")) {
      const fillerStyle = getComputedStyle(child);
      naturalChildrenWidth +=
        (Number.parseFloat(fillerStyle.marginLeft || "0") || 0) +
        (Number.parseFloat(fillerStyle.marginRight || "0") || 0);
      continue;
    }
    const titleEl = child.matches("[data-aggregate-title]")
      ? child
      : child.querySelector<HTMLElement>("[data-aggregate-title]");
    if (titleEl) {
      const overflow = Math.max(0, titleEl.scrollWidth - titleEl.clientWidth);
      const naturalWidth = child.offsetWidth + overflow;
      naturalChildrenWidth +=
        minTitleWidthPx !== undefined ? Math.min(naturalWidth, minTitleWidthPx) : naturalWidth;
    } else {
      naturalChildrenWidth += child.offsetWidth;
    }
  }
  if (visibleChildCount > 1) {
    naturalChildrenWidth += gap * (visibleChildCount - 1);
  }

  const freeSpace = ringsEl.offsetWidth + (titleSlot.clientWidth - naturalChildrenWidth) - 4;
  return Math.max(0, Math.floor(freeSpace));
}

function formatAggregateRingLabel(
  gt: ReturnType<typeof useGT>,
  kind: AggregateRingStatusKind,
  count: number,
): string {
  switch (kind) {
    case "needsInput":
      return gt`${plural(
        { count },
        {
          one: part`${{ count }} needs input`,
          other: part`${{ count }} need input`,
        },
      )}`;
    case "working":
      return gt`${{ count }} working`;
    case "waiting":
      return gt`${{ count }} waiting`;
    case "failed":
      return gt`${{ count }} failed`;
    case "done":
      return gt`${{ count }} done`;
  }
}

function ShowMoreCombinedRing(props: {
  readonly ring: ShowMoreSplitRingGeometry;
  readonly label?: string | undefined;
}) {
  const { ring, label } = props;
  if (ring.mode === "none") return null;
  const a11yProps = label ? { role: "img" as const, "aria-label": label } : { "aria-hidden": true };
  if (ring.mode === "working") {
    return (
      <CircleDashedIcon
        {...a11yProps}
        data-show-more-ring="working"
        className={cn("size-3.5 shrink-0", RING_TONE_CLASS_NAME.working)}
      />
    );
  }
  if (ring.mode === "waiting") {
    return (
      <CircleDotDashedIcon
        {...a11yProps}
        data-show-more-ring="waiting"
        className={cn("size-3.5 shrink-0", RING_TONE_CLASS_NAME.waiting)}
      />
    );
  }
  const { workingArc, waitingArc } = ring;
  return (
    <svg
      {...a11yProps}
      data-show-more-ring="working-waiting"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      strokeWidth="2.4"
      strokeLinecap="round"
      className="size-3.5 shrink-0"
    >
      {workingArc ? (
        <circle
          cx="12"
          cy="12"
          r={SHOW_MORE_RING_RADIUS}
          transform="rotate(-90 12 12)"
          stroke="currentColor"
          strokeDasharray={workingArc.dashArray}
          strokeDashoffset={workingArc.dashOffset}
          data-show-more-ring-arc="working"
          className={RING_TONE_CLASS_NAME.working}
        />
      ) : null}
      {waitingArc ? (
        <circle
          cx="12"
          cy="12"
          r={SHOW_MORE_RING_RADIUS}
          transform="rotate(-90 12 12)"
          stroke="currentColor"
          strokeDasharray={waitingArc.dashArray}
          strokeDashoffset={waitingArc.dashOffset}
          data-show-more-ring-arc="waiting"
          className={RING_TONE_CLASS_NAME.waiting}
        />
      ) : null}
    </svg>
  );
}

export function SidebarShowMoreButton(props: {
  readonly showMore: boolean;
  readonly hiddenCount: number;
  readonly counts?: AggregateRingCounts | undefined;
  readonly ringsTestId?: string | undefined;
  readonly chevronClassName?: string | undefined;
  readonly className: string;
  readonly "data-sidebar-row": string;
  readonly "data-sidebar-parent"?: string;
  readonly "aria-expanded"?: boolean;
  readonly onClick: () => void;
}) {
  const gt = useGT();
  const descriptionId = useId();
  const summary = props.showMore && props.counts ? summarizeShowMoreStatus(props.counts) : null;
  const hasStatus = summary !== null && summary.slots.length > 0;
  const statusLabel = hasStatus
    ? summary.tooltipItems
        .map((item) => formatAggregateRingLabel(gt, item.kind, item.count))
        .join(", ")
    : null;
  const ringLabel =
    summary !== null && summary.ring.mode !== "none"
      ? [
          ...(summary.ring.working > 0
            ? [formatAggregateRingLabel(gt, "working", summary.ring.working)]
            : []),
          ...(summary.ring.waiting > 0
            ? [formatAggregateRingLabel(gt, "waiting", summary.ring.waiting)]
            : []),
        ].join(", ")
      : null;

  const button = (
    <button
      type="button"
      data-aggregate-row
      data-sidebar-row={props["data-sidebar-row"]}
      data-sidebar-parent={props["data-sidebar-parent"]}
      aria-expanded={props["aria-expanded"]}
      aria-describedby={statusLabel ? descriptionId : undefined}
      onClick={props.onClick}
      className={props.className}
    >
      <ChevronDownIcon
        aria-hidden
        className={cn(props.chevronClassName ?? "size-4 shrink-0", !props.showMore && "rotate-180")}
      />
      <span data-aggregate-title-slot className="flex min-w-0 flex-1 items-center gap-2">
        <span data-aggregate-title className="min-w-0 truncate">
          {props.showMore
            ? gt`${plural(
                { count: props.hiddenCount },
                {
                  one: part`Show ${{ count: props.hiddenCount }} more`,
                  other: part`Show ${{ count: props.hiddenCount }} more`,
                },
              )}`
            : gt`Show less`}
        </span>
        {hasStatus ? (
          <span
            aria-hidden
            data-testid={props.ringsTestId ?? "sidebar-show-more-status-icons"}
            className="inline-flex shrink-0 items-center gap-1.5"
          >
            {summary.slots.map((slot) => {
              if (slot === "ring") {
                return (
                  <ShowMoreCombinedRing
                    key="ring"
                    ring={summary.ring}
                    label={ringLabel ?? undefined}
                  />
                );
              }
              const Icon = RING_ICONS[slot];
              return (
                <Icon
                  key={slot}
                  aria-hidden
                  data-show-more-needs-input={slot === "needsInput" ? true : undefined}
                  data-show-more-failed={slot === "failed" ? true : undefined}
                  data-show-more-done={slot === "done" ? true : undefined}
                  className={cn("size-3.5 shrink-0", RING_TONE_CLASS_NAME[slot])}
                />
              );
            })}
          </span>
        ) : null}
      </span>
    </button>
  );

  return statusLabel ? (
    <>
      <SharedTooltipTrigger render={<span className="block w-full" />} label={statusLabel}>
        {button}
      </SharedTooltipTrigger>
      <span id={descriptionId} className="sr-only">
        {statusLabel}
      </span>
    </>
  ) : (
    button
  );
}

export function SidebarAggregateRings(props: {
  readonly counts: AggregateRingCounts;
  readonly memberStates?: AggregateRingMemberStates | undefined;
  readonly labelOverrides?: Partial<Record<AggregateRingStatusKind, string>> | undefined;
  readonly minTitleWidthPx?: number | undefined;
  readonly measureKey?: string | number | undefined;
  readonly className?: string | undefined;
  readonly "data-testid"?: string | undefined;
}) {
  const gt = useGT();
  const sidebarWidth = useSidebarMeasuredWidth();
  const containerRef = useRef<HTMLSpanElement>(null);
  const [availableWidthPx, setAvailableWidthPx] = useState<number | null>(null);

  const normalized = normalizeAggregateRingCounts(props.counts);
  const countsKey = aggregateRingCountsKey(normalized);
  const fittedLayout = fitAggregateRingGroups(normalized, availableWidthPx);
  const fitted = fittedLayout.groups;
  const currentShown = shownByKindFromFitted(fitted);
  const currentShownKey = shownByKindKey(currentShown);

  const [animState, setAnimState] = useState<{
    readonly countsKey: string;
    readonly counts: NormalizedAggregateRingCounts;
    readonly memberStates: AggregateRingMemberStates | undefined;
    readonly shownKey: string;
    readonly shownByKind: Readonly<Record<AggregateRingStatusKind, number>>;
    readonly tick: number;
    readonly transitions: Readonly<Record<AggregateRingStatusKind, AggregateRingKindTransition>>;
    readonly ghosts: readonly ExitingFinishedGhost[];
  }>(() => ({
    countsKey,
    counts: normalized,
    memberStates: props.memberStates,
    shownKey: currentShownKey,
    shownByKind: currentShown,
    tick: 0,
    transitions: EMPTY_TRANSITIONS,
    ghosts: EMPTY_GHOSTS,
  }));

  if (animState.countsKey !== countsKey || !shallow(animState.memberStates, props.memberStates)) {
    const reduced = prefersReducedMotion();
    if (reduced) {
      setAnimState({
        countsKey,
        counts: normalized,
        memberStates: props.memberStates,
        shownKey: currentShownKey,
        shownByKind: currentShown,
        tick: animState.tick,
        transitions: EMPTY_TRANSITIONS,
        ghosts: EMPTY_GHOSTS,
      });
    } else {
      const transitions = planAggregateRingTransition({
        prevCounts: animState.counts,
        nextCounts: normalized,
        prevShownByKind: animState.shownByKind,
        nextShownByKind: currentShown,
        prevMembers: animState.memberStates,
        nextMembers: props.memberStates,
      });
      const nextTick = animState.tick + 1;
      const newGhosts: ExitingFinishedGhost[] = [];
      for (const kind of AGGREGATE_RING_ORDER) {
        const exitCount = transitions[kind].exitingFinishedCount;
        if (exitCount > 0) {
          newGhosts.push({ id: nextTick * 10 + newGhosts.length, kind });
        }
      }
      setAnimState({
        countsKey,
        counts: normalized,
        memberStates: props.memberStates,
        shownKey: currentShownKey,
        shownByKind: currentShown,
        tick: nextTick,
        transitions,
        ghosts: newGhosts.length > 0 ? newGhosts : animState.ghosts,
      });
    }
  } else if (animState.shownKey !== currentShownKey) {
    // Resize re-fitting updates shown counts without animating.
    setAnimState({
      ...animState,
      shownKey: currentShownKey,
      shownByKind: currentShown,
      transitions: EMPTY_TRANSITIONS,
    });
  }

  const lastMeasuredTriggerRef = useRef<string | null>(null);
  const measureTrigger = `${sidebarWidth ?? "auto"}:${countsKey}:${props.minTitleWidthPx ?? ""}:${props.measureKey ?? ""}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures free row width from the DOM when sizing inputs change
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el || countsKey === "0:0:0:0:0" || sidebarWidth === 0) return;
    if (lastMeasuredTriggerRef.current === measureTrigger) return;
    const measured = measureAvailableRingsWidth(el, props.minTitleWidthPx);
    if (measured !== null) {
      lastMeasuredTriggerRef.current = measureTrigger;
      setAvailableWidthPx((previous) => (previous === measured ? previous : measured));
    }
  }, [countsKey, measureTrigger, props.minTitleWidthPx, sidebarWidth]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears temporary 450ms finished-ring exit ghosts once their one-shot animation completes
  useEffect(() => {
    if (animState.ghosts.length === 0) return;
    const timer = window.setTimeout(() => {
      setAnimState((current) =>
        current.ghosts.length === 0 ? current : { ...current, ghosts: EMPTY_GHOSTS },
      );
    }, FINISH_EXIT_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [animState.ghosts]);

  const hasVisible = hasAnyAggregateRingCounts(normalized) || animState.ghosts.length > 0;
  if (!hasVisible) return null;

  const labelFor = (kind: AggregateRingStatusKind, count: number): string => {
    const override = props.labelOverrides?.[kind];
    if (override !== undefined) return override;
    return formatAggregateRingLabel(gt, kind, count);
  };

  const fittedByKind = new Map(fitted.map((group) => [group.kind, group] as const));
  const ghostByKind = new Map(animState.ghosts.map((ghost) => [ghost.kind, ghost] as const));
  const useAltAnim = animState.tick % 2 === 1;
  const isCollapsedEmpty =
    fitted.length === 0 && fittedLayout.overflowCount === 0 && animState.ghosts.length === 0;
  const foldedOverflowLabel =
    fittedLayout.overflowGroups.length > 0
      ? fittedLayout.overflowGroups.map((group) => labelFor(group.kind, group.count)).join(", ")
      : null;

  return (
    <span
      ref={containerRef}
      data-testid={props["data-testid"] ?? "sidebar-aggregate-rings"}
      aria-hidden={isCollapsedEmpty || undefined}
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 tabular-nums",
        isCollapsedEmpty && "-ml-1.5 w-0 overflow-hidden",
        props.className,
      )}
    >
      {AGGREGATE_RING_ORDER.map((kind) => {
        const group = fittedByKind.get(kind);
        const ghost = ghostByKind.get(kind);
        if (!group && !ghost) return null;

        const Icon = RING_ICONS[kind];
        const toneClassName = RING_TONE_CLASS_NAME[kind];
        const transition = animState.transitions[kind];

        if (!group && ghost) {
          return (
            <span
              key={`${kind}-exit-${ghost.id}`}
              aria-hidden
              data-aggregate-exiting="true"
              className="inline-flex items-center overflow-hidden"
            >
              <span className="inline-flex shrink-0 animate-aggregate-ring-finish-out motion-reduce:animate-none">
                <CircleCheckIcon className="size-3.5 shrink-0 text-success-foreground" />
              </span>
            </span>
          );
        }

        const activeGroup = group!;
        const label = labelFor(kind, activeGroup.count);
        const totalSlots = activeGroup.shownRings + (ghost ? 1 : 0);

        return (
          <SharedTooltipTrigger
            key={kind}
            render={
              <span
                role="img"
                aria-label={label}
                data-aggregate-kind={kind}
                className={cn("inline-flex items-center gap-0.5", toneClassName)}
              />
            }
            label={label}
          >
            <span className="inline-flex items-center">
              {Array.from({ length: activeGroup.shownRings }, (_, index) => {
                const hasNextRing = index + 1 < totalSlots;
                const isEntering =
                  transition.enteringFromIndex !== null && index >= transition.enteringFromIndex;
                const animClass =
                  kind === "needsInput" && transition.wiggle
                    ? useAltAnim
                      ? "animate-aggregate-ring-wiggle-alt motion-reduce:animate-none"
                      : "animate-aggregate-ring-wiggle motion-reduce:animate-none"
                    : isEntering
                      ? "animate-aggregate-ring-spin-in motion-reduce:animate-none"
                      : undefined;
                return (
                  <span
                    key={index}
                    className={cn(
                      "inline-flex size-3.5 shrink-0 items-center justify-center",
                      index > 0 && "-ml-1.5",
                      hasNextRing && OVERLAPPED_RING_MASK_CLASS_NAME,
                      animClass,
                    )}
                  >
                    <Icon aria-hidden className="size-3.5 shrink-0" />
                  </span>
                );
              })}
              {ghost ? (
                <span
                  key={`ghost-${ghost.id}`}
                  aria-hidden
                  data-aggregate-exiting="true"
                  className={cn(
                    "inline-flex size-3.5 shrink-0 items-center justify-center overflow-hidden animate-aggregate-ring-finish-out motion-reduce:animate-none",
                    activeGroup.shownRings > 0 && "-ml-1.5",
                  )}
                >
                  <CircleCheckIcon className="size-3.5 shrink-0 text-success-foreground" />
                </span>
              ) : null}
            </span>
            {activeGroup.overflowLabel !== null ? (
              <span
                data-aggregate-overflow
                className={cn(
                  "text-2xs leading-none font-medium tabular-nums",
                  transition.popOverflow &&
                    (useAltAnim
                      ? "animate-aggregate-ring-pop-alt motion-reduce:animate-none"
                      : "animate-aggregate-ring-pop motion-reduce:animate-none"),
                )}
              >
                {activeGroup.overflowLabel}
              </span>
            ) : null}
          </SharedTooltipTrigger>
        );
      })}
      {fittedLayout.overflowCount > 0 && foldedOverflowLabel !== null ? (
        <SharedTooltipTrigger
          render={
            <span
              role="img"
              aria-label={foldedOverflowLabel}
              data-aggregate-folded-overflow
              className="text-2xs leading-none font-medium tabular-nums text-sidebar-muted-foreground"
            />
          }
          label={foldedOverflowLabel}
        >
          {`+${fittedLayout.overflowCount}`}
        </SharedTooltipTrigger>
      ) : null}
    </span>
  );
}
