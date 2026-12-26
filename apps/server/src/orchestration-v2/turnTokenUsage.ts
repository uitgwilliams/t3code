import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts/orchestrationV2";

const UNAVAILABLE_TURN_TOKEN_USAGE = {
  usageScope: "main_agent",
  usageStatus: "unavailable",
  hasSubagents: false,
} as const satisfies NonNullable<OrchestrationV2ProviderTurn["turnTokenUsage"]>;

export function isEndedProviderTurn(status: OrchestrationV2ProviderTurn["status"]): boolean {
  return (
    status === "completed" ||
    status === "interrupted" ||
    status === "failed" ||
    status === "cancelled"
  );
}

export function withTerminalTurnUsage<T extends OrchestrationV2ProviderTurn>(turn: T): T {
  if (
    turn.runAttemptId === null ||
    turn.turnTokenUsage !== undefined ||
    !isEndedProviderTurn(turn.status)
  ) {
    return turn;
  }
  return { ...turn, turnTokenUsage: UNAVAILABLE_TURN_TOKEN_USAGE };
}
