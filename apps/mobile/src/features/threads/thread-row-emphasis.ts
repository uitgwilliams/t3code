import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";

export function shouldDimIdleThreadRow(input: {
  readonly recede: boolean;
  readonly status: ThreadListStatus;
  readonly pmInactive: boolean | undefined;
}): boolean {
  return input.recede && input.status === "ready" && (input.pmInactive ?? true);
}

/** The card dims while its thread is busy; the title's weight follows the shared recede rule. */
export function shouldFadeThreadRow(input: {
  readonly status: ThreadListStatus;
  readonly selected: boolean;
}): boolean {
  return (
    !input.selected &&
    (input.status === "preparing" || input.status === "working" || input.status === "waiting")
  );
}
