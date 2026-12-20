export function showParentStatus(input: {
  expanded: boolean;
  hasUnsettledSubthreads: boolean;
  icon: string | null;
}): boolean {
  if (input.icon === null || input.icon === "doneViewed") return false;
  if (!input.expanded || !input.hasUnsettledSubthreads) return true;
  return ["failed", "input", "action", "approval", "request", "woke"].includes(input.icon);
}
