import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { projectLeadThreadKey } from "@t3tools/client-runtime/state/threads";

export function sidebarInputSignatures(
  thread: Pick<
    EnvironmentThreadShell,
    | "environmentId"
    | "id"
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingUserInputAt"
    | "pendingGuestMessageCount"
    | "pendingSubagentRequest"
    | "source"
  >,
  includeDelegated = false,
): string[] {
  const key = projectLeadThreadKey(thread);
  const runtimeRequest = thread.source?.pendingRuntimeRequest;
  const signatures: string[] = [];
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) {
    signatures.push(
      JSON.stringify([
        key,
        thread.hasPendingApprovals ? "approval" : "input",
        runtimeRequest?.id ?? thread.pendingUserInputAt,
      ]),
    );
  }
  if (includeDelegated && thread.pendingSubagentRequest != null) {
    signatures.push(JSON.stringify([key, "delegated", thread.pendingSubagentRequest]));
  }
  // The shell exposes the number of pending guest messages without their IDs.
  for (let index = 0; index < (thread.pendingGuestMessageCount ?? 0); index += 1) {
    signatures.push(JSON.stringify([key, "request", index]));
  }
  return signatures;
}

export function hasUnseenSidebarInput(
  pending: readonly string[],
  seen: readonly string[],
): boolean {
  return pending.some((signature) => !seen.includes(signature));
}
