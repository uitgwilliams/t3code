import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { assertBaseProjection, projectionFor } from "../shared.ts";

export function assertCodexModelRerouteOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 2,
    runStatuses: ["completed", "completed"],
  });
  const [first, second] = projectionFor(result, transcript.scenario).providerTurns;
  // The reroute names the first turn only. The second turn requests Luna again.
  assert.equal(first?.model, "gpt-6-astra");
  assert.deepEqual(first?.turnTokenUsage?.models, ["gpt-6-astra"]);
  assert.equal(second?.model, "gpt-6-luna");
  assert.deepEqual(second?.turnTokenUsage?.models, ["gpt-6-luna"]);
}
