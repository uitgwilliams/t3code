export const MAINTENANCE_GAP_MS = 250;
const PAUSE_FRAMES = 16_000;
const RESUME_FRAMES = 4_000;
const STALLED_MS = 60_000;

export interface WalFrames {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

export function passiveCheckpointOutcome(passive: WalFrames, noop: WalFrames | undefined) {
  if (passive.busy) return "passive_busy";
  if (passive.log <= passive.checkpointed) return "passive_drained";
  if (passive.log < (noop?.log ?? 0) || passive.checkpointed > (noop?.checkpointed ?? 0)) {
    return "passive_progress";
  }
  return "passive_stalled";
}

export class MaintenanceBudget {
  notBefore = 0;
  private overruns = 0;
  private frames: WalFrames | undefined;
  private pendingSince: number | undefined;
  private progressAt = 0;
  private paused = false;
  private recoverySamples = 0;
  private recoveredProgress = false;
  private available = false;
  private readonly requireWal: boolean;

  constructor(requireWal: boolean) {
    this.requireWal = requireWal;
  }

  observeWal(now: number, frames: WalFrames | undefined) {
    this.available = frames !== undefined && frames.busy === 0;
    if (!this.available || frames === undefined) {
      this.recoverySamples = 0;
      return;
    }
    const previous = this.frames;
    this.frames = frames;
    const pending = this.pendingFrames;
    const progress =
      previous === undefined ||
      frames.log < previous.log ||
      frames.checkpointed !== previous.checkpointed ||
      pending === 0;
    if (progress || this.pendingSince === undefined) this.progressAt = now;
    this.pendingSince = pending === 0 ? undefined : (this.pendingSince ?? now);

    if (pending >= PAUSE_FRAMES || this.stalled(now)) {
      this.paused = true;
      this.recoverySamples = 0;
      this.recoveredProgress = false;
    } else if (this.paused) {
      this.recoveredProgress ||= progress;
      this.recoverySamples = pending < RESUME_FRAMES ? this.recoverySamples + 1 : 0;
      if (this.recoverySamples >= 2 && this.recoveredProgress) this.paused = false;
    }
  }

  private stalled(now: number) {
    return this.pendingFrames > 0 && now - this.progressAt >= STALLED_MS;
  }

  walAllows(now: number) {
    if (!this.requireWal) return true;
    if (this.stalled(now)) {
      this.paused = true;
      this.recoverySamples = 0;
      this.recoveredProgress = false;
    }
    return this.available && !this.paused;
  }

  get pendingFrames() {
    return this.frames === undefined ? 0 : Math.max(0, this.frames.log - this.frames.checkpointed);
  }

  walStatus(now: number) {
    return {
      available: this.available,
      logFrames: Math.max(0, this.frames?.log ?? 0),
      checkpointedFrames: Math.max(0, this.frames?.checkpointed ?? 0),
      pendingFrames: this.pendingFrames,
      pendingMs: this.pendingSince === undefined ? 0 : now - this.pendingSince,
    };
  }

  finish(now: number, heldMs: number, busy: boolean, jitterMs: number) {
    const overrun = heldMs > 25;
    this.overruns = overrun ? Math.min(7, this.overruns + 1) : 0;
    const backoff = overrun ? Math.min(60_000, 500 * 2 ** this.overruns) : busy ? 1000 : 0;
    this.notBefore = now + Math.max(MAINTENANCE_GAP_MS, 19 * heldMs, backoff) + jitterMs;
    return overrun;
  }
}
