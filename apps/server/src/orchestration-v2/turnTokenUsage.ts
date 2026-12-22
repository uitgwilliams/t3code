import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts";

export const UNAVAILABLE_TURN_TOKEN_USAGE = {
  usageScope: "main_agent",
  usageStatus: "unavailable",
  hasSubagents: false,
} as const satisfies NonNullable<OrchestrationV2ProviderTurn["turnTokenUsage"]>;

export function withTerminalTurnUsage<T extends OrchestrationV2ProviderTurn>(turn: T): T {
  if (turn.runAttemptId === null || turn.turnTokenUsage !== undefined ||
      turn.status === "pending" || turn.status === "running") return turn;
  return { ...turn, turnTokenUsage: UNAVAILABLE_TURN_TOKEN_USAGE };
}
