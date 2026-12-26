import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { OPENCODE_TRIAL_SANDBOX_OPTION } from "@t3tools/contracts/providerPolicy";

import { Provider, Story, Thread } from "../../testkit/story/Story.ts";

const openCodeModel = {
  instanceId: ProviderInstanceId.make("opencode"),
  model: "opencode-go/deepseek-v4.1-flash",
};
const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const trialModel = {
  ...openCodeModel,
  options: [{ id: OPENCODE_TRIAL_SANDBOX_OPTION, value: "opencode-trial-rw-sandbox" }],
};

const story = Story.make({
  name: "provider-turn-start-service",
  defaultModel: openCodeModel,
  providers: { opencode: { driver: "opencode" }, codex: { driver: "codex" } },
});

it.effect("refuses an OpenCode follow-up that drops the thread's trial option", () => {
  const t = Thread.ref("trial-follow-up");
  return story(
    Story.when(Thread.create(t, { modelSelection: trialModel })),
    Story.when(Thread.send(t, "Trial work", { modelSelection: trialModel })),
    Story.runs(t, ["failed"]),
    Story.when(Thread.send(t, "Carry on", { modelSelection: openCodeModel })),
    // Nothing answers a provider call here, so opening a session would fail the story.
    Story.runs(t, ["failed", "failed"]),
    Story.projection(t, ({ turnItems }) =>
      assert.deepEqual(
        turnItems.flatMap((item) => (item.type === "error" ? [item.title] : [])),
        ["OpenCode trial worktree refused", "OpenCode trial follow-up refused"],
      ),
    ),
  );
});

it.effect.each([
  { kind: "another provider after a trial", first: trialModel, next: codexModel },
  { kind: "OpenCode without an earlier trial", first: undefined, next: openCodeModel },
])("starts a follow-up on $kind", ({ first, next }) => {
  const t = Thread.ref("allowed-follow-up");
  return story(
    Story.when(Thread.create(t, { modelSelection: first ?? openCodeModel })),
    Story.when(Thread.send(t, "First", { modelSelection: first ?? openCodeModel })),
    ...(first === undefined
      ? [Story.turnStarts(t, "First"), Story.emit(Provider.turnCompleted(t))]
      : []),
    Story.when(Thread.send(t, "Carry on", { modelSelection: next })),
    Story.turnStarts(t, /Carry on/),
    Story.emit(Provider.turnCompleted(t)),
    Story.runs(t, [first === undefined ? "completed" : "failed", "completed"]),
  );
});
