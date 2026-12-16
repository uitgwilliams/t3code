import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import {
  canonicalSwitchSelectionsEqual,
  SwitchApplyInput,
  SwitchReceipt,
  SwitchRejectionReason,
} from "./switchFence.ts";

const decodeApplyInput = Schema.decodeUnknownEffect(SwitchApplyInput);
const encodeApplyInput = Schema.encodeUnknownEffect(SwitchApplyInput);
const decodeRejectionReason = Schema.decodeUnknownEffect(SwitchRejectionReason);
const decodeReceipt = Schema.decodeUnknownEffect(SwitchReceipt);

it.effect("decodes legacy #155 SwitchApplyInput without options or expectedSelectionSequence", () =>
  Effect.gen(function* () {
    const decoded = yield* decodeApplyInput({
      requestId: "legacy-req",
      threadId: "thread-1",
      expected: { instanceId: "codex", model: "gpt-6.3-astra" },
      generation: 0,
      target: { instanceId: "antigravity", model: "gemini-4-neon" },
    });
    assert.strictEqual(decoded.expected.instanceId, ProviderInstanceId.make("codex"));
    assert.strictEqual(decoded.expected.model, "gpt-6.3-astra");
    assert.isUndefined(decoded.expected.options);
    assert.isUndefined(decoded.expectedSelectionSequence);
    const encoded = yield* encodeApplyInput(decoded);
    assert.isUndefined(encoded.expectedSelectionSequence);
    assert.isUndefined(encoded.expected.options);
  }),
);

it.effect(
  "decodes full-selection SwitchApplyInput with array, map, or empty options and selection sequence",
  () =>
    Effect.gen(function* () {
      const fromMap = yield* decodeApplyInput({
        requestId: "full-map",
        threadId: "thread-1",
        expected: {
          instanceId: "codex",
          model: "gpt-6.3-astra",
          options: { reasoningEffort: "medium", fastMode: false },
        },
        expectedSelectionSequence: 7,
        generation: 1,
        target: {
          instanceId: "antigravity",
          model: "gemini-4-neon",
          options: { thought_level: "medium" },
        },
      });
      assert.deepStrictEqual(fromMap.expected.options, [
        { id: "reasoningEffort", value: "medium" },
        { id: "fastMode", value: false },
      ]);
      assert.strictEqual(fromMap.expectedSelectionSequence, 7);

      const fromNull = yield* decodeApplyInput({
        requestId: "full-null",
        threadId: "thread-1",
        expected: { instanceId: "codex", model: "gpt-6.3-astra", options: null },
        expectedSelectionSequence: 7,
        generation: 1,
        target: { instanceId: "antigravity", model: "gemini-4-neon" },
      });
      assert.deepStrictEqual(fromNull.expected.options, []);

      const sequenceOnly = yield* decodeApplyInput({
        requestId: "full-seq-only",
        threadId: "thread-1",
        expected: { instanceId: "codex", model: "gpt-6.3-astra" },
        expectedSelectionSequence: 7,
        generation: 1,
        target: { instanceId: "antigravity", model: "gemini-4-neon" },
      });
      assert.isUndefined(sequenceOnly.expected.options);
      assert.strictEqual(sequenceOnly.expectedSelectionSequence, 7);

      for (const options of [
        { reasoningEffort: "medium" },
        [{ id: "reasoningEffort", value: "medium" }],
        [],
        null,
      ]) {
        const missingSequence = yield* decodeApplyInput({
          requestId: "options-without-seq",
          threadId: "thread-1",
          expected: { instanceId: "codex", model: "gpt-6.3-astra", options },
          generation: 1,
          target: { instanceId: "antigravity", model: "gemini-4-neon" },
        }).pipe(Effect.result);
        assert.strictEqual(missingSequence._tag, "Failure");
      }
    }),
);

it.effect(
  "accepts selection_sequence_mismatch and decodes applied receipts with or without selectionSequence",
  () =>
    Effect.gen(function* () {
      assert.strictEqual(
        yield* decodeRejectionReason("selection_sequence_mismatch"),
        "selection_sequence_mismatch",
      );
      const base = {
        state: "applied" as const,
        requestId: "req-1",
        threadId: ThreadId.make("thread-1"),
        previous: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.3-astra" },
        selection: { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini-4-neon" },
        generation: 1,
        sequence: 12,
        decidedAt: "2026-12-16T19:00:00.000Z",
      };
      const legacy = yield* decodeReceipt(base);
      assert.strictEqual(legacy.state, "applied");
      const extended = yield* decodeReceipt({ ...base, selectionSequence: 12 });
      assert.strictEqual(extended.state, "applied");
      if (extended.state === "applied") {
        assert.strictEqual(extended.selectionSequence, 12);
      }
    }),
);

it("keeps Claude Ultracode on and off distinct in canonical comparison", () => {
  const claude = ProviderInstanceId.make("claude");
  assert.isFalse(
    canonicalSwitchSelectionsEqual(
      {
        instanceId: claude,
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "ultracode" }],
      },
      {
        instanceId: claude,
        model: "claude-opus-5-5",
        options: [
          { id: "effort", value: "ultracode" },
          { id: "ultracode", value: false },
        ],
      },
    ),
  );
  assert.isFalse(
    canonicalSwitchSelectionsEqual(
      {
        instanceId: claude,
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "high" }],
      },
      {
        instanceId: claude,
        model: "claude-opus-5-5",
        options: [
          { id: "effort", value: "high" },
          { id: "ultracode", value: false },
        ],
      },
    ),
  );
  assert.isTrue(
    canonicalSwitchSelectionsEqual(
      {
        instanceId: claude,
        model: "claude-opus-5-5",
        options: [
          { id: "fastMode", value: false },
          { id: "variant", value: "t3:default" },
          { id: "effort", value: "high" },
        ],
      },
      {
        instanceId: claude,
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "high" }],
      },
    ),
  );
});
