import { useEffect, useEffectEvent, useId } from "react";

export const LIVE_REFRESH_MIN_INTERVAL_MS = 10_000;

const LIVE_REFRESH_INTERVAL_MS = 5 * 60_000;

const LIVE_REFRESH_IDLE_AFTER_MS = 6 * 60_000;

function shouldLiveRefresh(input: {
  readonly visible: boolean;
  readonly now: number;
  readonly lastRefreshedAt: number;
}): boolean {
  return input.visible && input.now - input.lastRefreshedAt >= LIVE_REFRESH_MIN_INTERVAL_MS;
}

/**
 * A view nobody has read this session is left alone: mounting it starts its own read, and
 * refreshing on top of that cancels the request in flight and pays for the same answer twice.
 */
function shouldRefreshOnArrival(input: {
  readonly visible: boolean;
  readonly now: number;
  readonly lastRefreshedAt: number | undefined;
}): boolean {
  return (
    input.lastRefreshedAt !== undefined &&
    shouldLiveRefresh({ ...input, lastRefreshedAt: input.lastRefreshedAt })
  );
}

function shouldRefreshOnInterval(input: {
  readonly visible: boolean;
  readonly now: number;
  readonly lastRefreshedAt: number;
  readonly lastInteractedAt: number;
  readonly minIntervalMs: number;
}): boolean {
  return (
    input.now - input.lastInteractedAt < LIVE_REFRESH_IDLE_AFTER_MS &&
    input.now - input.lastRefreshedAt >= input.minIntervalMs &&
    shouldLiveRefresh(input)
  );
}

// Survive remounts so returning to a view does not make fresh reads look overdue.
const lastRefreshedAtByView = new Map<string, number>();

let lastInteractedAt = 0;
const interactionWatchers = new Set<() => void>();
const INTERACTION_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel"] as const;
const noteInteraction = () => {
  const now = Date.now();
  const wasIdle = now - lastInteractedAt >= LIVE_REFRESH_IDLE_AFTER_MS;
  lastInteractedAt = now;
  if (wasIdle) for (const resume of interactionWatchers) resume();
};

function watchInteraction(resume: () => void): () => void {
  if (interactionWatchers.size === 0) {
    lastInteractedAt = Date.now();
    for (const event of INTERACTION_EVENTS) {
      document.addEventListener(event, noteInteraction, { passive: true });
    }
  }
  interactionWatchers.add(resume);
  return () => {
    interactionWatchers.delete(resume);
    if (interactionWatchers.size > 0) return;
    for (const event of INTERACTION_EVENTS) {
      document.removeEventListener(event, noteInteraction);
    }
  };
}

export function useLiveRefresh(
  /** Returns `false` when it skipped the read, so the skip starts no cooldown. */
  refresh: (() => boolean | void) | null,
  options: {
    readonly enabled?: boolean;
    readonly key?: string;
    /** `null` turns off the periodic refresh, for a read too costly to repeat unasked. */
    readonly intervalMs?: number | null;
    /**
     * Refresh every time the view is enabled unless it read within the floor, skipping the
     * first-read rule: for a view that stays mounted while hidden, so its mount-time read can be
     * long stale when shown.
     */
    readonly refreshOnShow?: boolean;
    readonly coalesceInterval?: boolean;
  } = {},
): void {
  const {
    enabled = true,
    key,
    intervalMs = LIVE_REFRESH_INTERVAL_MS,
    refreshOnShow = false,
    coalesceInterval = false,
  } = options;
  const runRefresh = useEffectEvent((viewId: string, now: number) => {
    if (refresh !== null && refresh() !== false) lastRefreshedAtByView.set(viewId, now);
  });
  const fallbackViewId = useId();
  const viewId = key ?? fallbackViewId;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- arrival refresh tied to window focus, page visibility, and user interaction listeners
  useEffect(() => {
    if (!enabled) return;
    const read = (now: number) => runRefresh(viewId, now);
    const visible = () => document.visibilityState === "visible";
    const onArrival = () => {
      const now = Date.now();
      if (now - lastInteractedAt >= LIVE_REFRESH_IDLE_AFTER_MS) return;
      const lastRefreshedAt = lastRefreshedAtByView.get(viewId);
      if (lastRefreshedAt === undefined) {
        // A refreshOnShow view's first read may have been skipped; seeding here would fake one.
        if (refreshOnShow) {
          if (visible()) read(now);
        } else lastRefreshedAtByView.set(viewId, now);
        return;
      }
      if (shouldRefreshOnArrival({ visible: visible(), now, lastRefreshedAt })) read(now);
    };
    const stopWatchingInteraction = watchInteraction(onArrival);
    if (refreshOnShow) {
      const now = Date.now();
      const lastRefreshedAt = lastRefreshedAtByView.get(viewId);
      if (lastRefreshedAt === undefined || now - lastRefreshedAt >= LIVE_REFRESH_MIN_INTERVAL_MS) {
        read(now);
      }
    } else onArrival();
    window.addEventListener("focus", onArrival);
    document.addEventListener("visibilitychange", onArrival);
    return () => {
      window.removeEventListener("focus", onArrival);
      document.removeEventListener("visibilitychange", onArrival);
      stopWatchingInteraction();
    };
  }, [enabled, viewId, refreshOnShow]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- periodic refresh timer paused while hidden and rescheduled from the last read on interval changes
  useEffect(() => {
    if (!enabled || intervalMs === null) return;
    const read = (now: number) => runRefresh(viewId, now);
    const visible = () => document.visibilityState === "visible";
    const onInterval = () => {
      const now = Date.now();
      const lastRefreshedAt = lastRefreshedAtByView.get(viewId) ?? now;
      if (
        shouldRefreshOnInterval({
          visible: visible(),
          now,
          lastRefreshedAt,
          lastInteractedAt,
          minIntervalMs: coalesceInterval ? intervalMs - LIVE_REFRESH_MIN_INTERVAL_MS : 0,
        })
      ) {
        read(now);
      }
    };

    let initialTimer: ReturnType<typeof setTimeout> | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    const clearTimers = () => {
      clearTimeout(initialTimer);
      clearInterval(timer);
      initialTimer = undefined;
      timer = undefined;
    };
    const syncTimer = () => {
      clearTimers();
      if (!visible()) return;
      const now = Date.now();
      const lastRefreshedAt = lastRefreshedAtByView.get(viewId) ?? now;
      const firstDelayMs = Math.max(
        Math.min(intervalMs, LIVE_REFRESH_MIN_INTERVAL_MS),
        lastRefreshedAt + intervalMs - now,
      );
      initialTimer = setTimeout(() => {
        initialTimer = undefined;
        onInterval();
        if (visible()) timer = setInterval(onInterval, intervalMs);
      }, firstDelayMs);
    };

    const stopWatchingInteraction = watchInteraction(syncTimer);
    syncTimer();
    document.addEventListener("visibilitychange", syncTimer);
    return () => {
      clearTimers();
      document.removeEventListener("visibilitychange", syncTimer);
      stopWatchingInteraction();
    };
  }, [enabled, viewId, intervalMs, coalesceInterval]);
}
